import { BrowserWindow } from 'electron';
import { HolyricsClient } from '../holyricsClient';
import { getMediaFilePath } from '../mediaPaths';
import { state } from '../state';
import {
  IManifestAsset,
  IManifestItem,
  IPreparedManifestItem,
  IProcessamentoVideos,
  IVideoPendente,
} from '../types';
import { itemAlerta } from './alerta';
import { baixarAsset, gravarEtag, temEtag } from './assets';
import { analisarVideo, converterVideo, nomeFinalVideo } from './converterVideo';
import { binariosFfmpeg } from './ffmpeg';
import { IPlaylistEntry, lerPlaylistDoEvento } from './schedule';

/**
 * Vídeos que ainda precisam baixar ou converter entram na playlist como um separador
 * ("⏳ Baixando: x.mp4") e são processados aqui, um por vez, depois que o Preparar termina. Cada
 * um que fica pronto toma o lugar do separador (SetMediaPlaylistItem).
 */

export type TFaseVideo = 'baixando' | 'convertendo';

export const nomeSeparador = (fase: TFaseVideo, arquivo: string) =>
  `⏳ ${fase === 'baixando' ? 'Baixando' : 'Convertendo'}: ${arquivo}`;

export interface IVideoNaFila {
  arquivo: string;
  asset: IManifestAsset;
  /** Fase escrita no separador que está na playlist agora. */
  fase: TFaseVideo;
  /** Posições do manifest que usam este arquivo (normalmente uma). */
  itens: {
    index: number;
    item: IManifestItem;
    /** Id do separador na playlist, quando foi possível vincular. */
    holyricsItemId?: string;
  }[];
}

/** Vídeo já pode ir direto pra playlist? (mesma versão da nuvem e num formato aceito) */
export async function videoPronto(item: IManifestItem, asset?: IManifestAsset): Promise<string | null> {
  if (!asset?.metadata) return null;
  const nome = nomeFinalVideo(item.arquivo as string);
  const caminho = await getMediaFilePath('video', nome);
  if (!(await temEtag(caminho, asset.metadata.etag))) return null;
  const analise = await analisarVideo(binariosFfmpeg(), caminho).catch((): null => null);
  return analise?.acao === 'none' ? nome : null;
}

interface IJob {
  dados: IProcessamentoVideos;
  controller: AbortController;
  /** Só existe depois que chega a vez do job na fila. */
  execucao?: Promise<void>;
}

const jobs = new Map<string, IJob>();
/** Um vídeo por vez, mesmo entre planos diferentes. */
let fila: Promise<void> = Promise.resolve();

const copiar = (dados: IProcessamentoVideos): IProcessamentoVideos => ({
  ...dados,
  videos: dados.videos.map((video) => ({ ...video })),
});

const publicar = (job: IJob) => {
  // Job cancelado (nova preparação do plano) não fala mais nada.
  if (job.controller.signal.aborted) return;
  for (const janela of BrowserWindow.getAllWindows()) {
    if (!janela.webContents.isDestroyed()) janela.webContents.send('holyrics:videos:progresso', copiar(job.dados));
  }
};

export const statusVideos = (): IProcessamentoVideos[] => [...jobs.values()].map((job) => copiar(job.dados));

export const haVideosProcessando = () => [...jobs.values()].some((job) => job.dados.status === 'running');

/** Cancela o processamento de um plano (ou de todos) e espera o que estiver em andamento parar. */
export async function cancelarVideos(planUuid?: string): Promise<void> {
  const alvos = [...jobs.values()].filter((job) => !planUuid || job.dados.planUuid === planUuid);
  for (const job of alvos) {
    job.controller.abort();
    jobs.delete(job.dados.planUuid);
  }
  await Promise.all(alvos.map((job) => job.execucao));
}

interface IPosicao {
  posicao: number;
  alvo: IVideoNaFila['itens'][number];
}

/** Acha na playlist os separadores de um vídeo — pelo id e, se não der, pelo nome. */
function localizar(playlist: IPlaylistEntry[], video: IVideoNaFila): IPosicao[] {
  const nome = nomeSeparador(video.fase, video.arquivo);
  const semPar = [...video.itens];
  const posicoes = playlist
    .map((entry, posicao) => ({ entry, posicao }))
    .filter(
      ({ entry }) =>
        entry.type === 'title' &&
        (entry.name === nome || video.itens.some((alvo) => alvo.holyricsItemId === String(entry.id))),
    );

  return posicoes.flatMap(({ entry, posicao }) => {
    const porId = semPar.findIndex((alvo) => alvo.holyricsItemId === String(entry.id));
    const [alvo] = semPar.splice(porId === -1 ? 0 : porId, 1);
    return alvo ? [{ posicao, alvo }] : [];
  });
}

/** Troca os separadores de um vídeo e devolve o id que cada item novo ganhou. */
async function trocar(
  client: HolyricsClient,
  job: IJob,
  eventDateTime: string,
  video: IVideoNaFila,
  novoItem: (alvo: IPosicao['alvo']) => Record<string, unknown>,
): Promise<{ alvo: IPosicao['alvo']; holyricsItemId?: string }[]> {
  const { holyricsEventId } = job.dados;
  const ler = () => lerPlaylistDoEvento(client, holyricsEventId, eventDateTime);
  const posicoes = localizar(await ler(), video);
  if (!posicoes.length) {
    throw new Error(`O separador de "${video.arquivo}" não está mais na playlist. Prepare o plano novamente.`);
  }

  for (const { posicao, alvo } of posicoes) {
    job.controller.signal.throwIfAborted();
    await client.request('SetMediaPlaylistItem', {
      index: posicao,
      item: novoItem(alvo),
      event_id: holyricsEventId,
    });
  }

  // O item trocado pode ganhar outro id — relê pra guardar o que vale.
  const depois = await ler().catch((err): IPlaylistEntry[] => {
    console.error('Falha ao reler a playlist após a troca:', err);
    return [];
  });
  return posicoes.map(({ posicao, alvo }) => ({
    alvo,
    holyricsItemId: depois[posicao] ? String(depois[posicao].id) : undefined,
  }));
}

async function processarVideo(
  client: HolyricsClient,
  job: IJob,
  eventDateTime: string,
  video: IVideoNaFila,
  linha: IVideoPendente,
): Promise<void> {
  const { signal } = job.controller;
  const atualizar = (mudanca: Partial<IVideoPendente>) => {
    Object.assign(linha, mudanca);
    publicar(job);
  };

  /** Só o texto do separador — se falhar, o vídeo segue sendo processado. */
  const mostrarFase = async (fase: TFaseVideo) => {
    if (video.fase === fase) return;
    try {
      const trocados = await trocar(client, job, eventDateTime, video, () => ({
        type: 'title',
        name: nomeSeparador(fase, video.arquivo),
      }));
      trocados.forEach(({ alvo, holyricsItemId }) => (alvo.holyricsItemId = holyricsItemId));
      video.fase = fase;
    } catch (err) {
      console.error(`Falha ao atualizar o separador de "${video.arquivo}":`, err);
    }
  };

  try {
    const item = video.itens[0].item;
    const etag = video.asset.metadata?.etag as string;

    atualizar({ step: 'baixando' });
    await baixarAsset(item, video.asset, signal);
    signal.throwIfAborted();

    atualizar({ step: 'convertendo', percent: 0 });
    await mostrarFase('convertendo');
    const nome = nomeFinalVideo(video.arquivo);
    const origem = await getMediaFilePath('video', video.arquivo);
    const destino = await getMediaFilePath('video', nome);
    // Outro plano na fila pode ter acabado de converter o mesmo arquivo.
    if (!(await videoPronto(item, video.asset))) {
      await converterVideo(binariosFfmpeg(), origem, destino, (percent) => atualizar({ percent }), signal).catch(
        (err) => {
          // O detalhe técnico do FFmpeg fica só no console.
          console.error(`Falha ao converter "${video.arquivo}":`, err);
          throw new Error('Não foi possível converter o vídeo. O arquivo pode estar corrompido.');
        },
      );
      await gravarEtag(destino, etag);
    }
    signal.throwIfAborted();

    const trocados = await trocar(client, job, eventDateTime, video, (alvo) => ({
      type: 'video',
      name: nome,
      settings: { repeat: !!alvo.item.settings?.repeat },
    }));
    for (const { alvo, holyricsItemId } of trocados) {
      const preparado: IPreparedManifestItem = { ...alvo.item };
      if (holyricsItemId) preparado.holyricsItemId = holyricsItemId;
      job.dados.preparedManifest[alvo.index] = preparado;
    }
    atualizar({ step: 'pronto', percent: undefined });
  } catch (err) {
    if (signal.aborted) return;
    console.error(`Falha ao processar o vídeo "${video.arquivo}":`, err);
    const motivo = (err as Error).message.split('\n')[0];
    atualizar({ step: 'falhou', percent: undefined, error: motivo });
    await trocar(client, job, eventDateTime, video, () =>
      itemAlerta(`O vídeo "${video.arquivo}" não pôde ser preparado. Prepare o plano novamente.`),
    ).catch((erro) => console.error('Falha ao colocar o alerta na playlist:', erro));
  }
}

export function iniciarVideos(args: {
  planUuid: string;
  holyricsEventId: string;
  eventDateTime: string;
  videos: IVideoNaFila[];
  /** O mesmo array devolvido pelo Preparar — é atualizado conforme os vídeos ficam prontos. */
  preparedManifest: IPreparedManifestItem[];
}): void {
  const job: IJob = {
    controller: new AbortController(),
    dados: {
      planUuid: args.planUuid,
      holyricsEventId: args.holyricsEventId,
      status: 'running',
      videos: args.videos.map(({ arquivo }) => ({ arquivo, step: 'na-fila' })),
      preparedManifest: args.preparedManifest,
    },
  };
  jobs.set(args.planUuid, job);
  publicar(job);

  const client = new HolyricsClient(state.requireConnection());
  fila = fila.then(async () => {
    if (job.controller.signal.aborted) return;
    job.execucao = (async () => {
      for (let posicao = 0; posicao < args.videos.length; posicao++) {
        if (job.controller.signal.aborted) return;
        await processarVideo(client, job, args.eventDateTime, args.videos[posicao], job.dados.videos[posicao]);
      }
      job.dados.status = 'done';
      publicar(job);
    })().catch((err) => console.error('Falha no processamento de vídeos:', err));
    await job.execucao;
  });
}
