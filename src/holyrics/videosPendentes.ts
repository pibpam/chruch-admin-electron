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
import { vincularItens } from './vincular';

/**
 * Vídeos que ainda precisam baixar ou converter entram na playlist como um separador
 * ("⏳ Preparando: x.mp4") e são processados aqui, um por vez, depois que o Preparar termina.
 * A cada um que termina, o culto é recriado com o vídeo no lugar do separador e o anterior é
 * apagado — trocar o item na playlist existente não atualizava a mídia no Holyrics.
 */

export const nomeSeparador = (arquivo: string) => `⏳ Preparando: ${arquivo}`;

export interface IVideoNaFila {
  arquivo: string;
  asset: IManifestAsset;
  /** Posições do manifest que usam este arquivo (normalmente uma). */
  itens: { index: number; item: IManifestItem }[];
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
/**
 * Culto que o app deixou selecionado por último. Não pergunta ao Holyrics qual está na tela: essa
 * conferência deixou o culto recriado sem seleção em uso real.
 */
let ultimoPreparado = '';

export const registrarPreparado = (holyricsEventId: string) => {
  ultimoPreparado = holyricsEventId;
};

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

/**
 * Cancela o processamento de um plano (ou de todos), espera o que estiver em andamento parar e
 * devolve o estado final de cada um.
 */
export async function cancelarVideos(planUuid?: string): Promise<IProcessamentoVideos[]> {
  const alvos = [...jobs.values()].filter((job) => !planUuid || job.dados.planUuid === planUuid);
  for (const job of alvos) {
    job.controller.abort();
    jobs.delete(job.dados.planUuid);
  }
  await Promise.all(alvos.map((job) => job.execucao));
  return alvos.map((job) => copiar(job.dados));
}

type TItens = (Record<string, unknown> | null)[];

interface ICulto {
  eventName: string;
  eventDateTime: string;
  manifest: IManifestItem[];
  /** O que cada posição do manifest põe na playlist — os separadores são substituídos aqui. */
  itens: TItens;
}

/**
 * Baixa e converte um vídeo e põe o resultado em `culto.itens`. Devolve como a linha dele deve
 * ficar depois que o culto for recriado (nada, se o processamento foi cancelado).
 */
async function processarVideo(
  job: IJob,
  culto: ICulto,
  video: IVideoNaFila,
  linha: IVideoPendente,
): Promise<Partial<IVideoPendente> | undefined> {
  const { signal } = job.controller;
  const atualizar = (mudanca: Partial<IVideoPendente>) => {
    // Só as mudanças de passo — a porcentagem encheria o log.
    if (mudanca.step) console.log(`Vídeo "${video.arquivo}": ${mudanca.step}`);
    Object.assign(linha, mudanca);
    publicar(job);
  };

  try {
    const item = video.itens[0].item;
    const etag = video.asset.metadata?.etag as string;

    atualizar({ step: 'baixando' });
    await baixarAsset(item, video.asset, signal);
    signal.throwIfAborted();

    atualizar({ step: 'convertendo', percent: 0 });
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

    for (const alvo of video.itens) {
      culto.itens[alvo.index] = { type: 'video', name: nome, settings: { repeat: !!alvo.item.settings?.repeat } };
    }
    return { step: 'pronto', percent: undefined };
  } catch (err) {
    if (signal.aborted) return;
    console.error(`Falha ao processar o vídeo "${video.arquivo}":`, err);
    const motivo = (err as Error).message.split('\n')[0];
    for (const alvo of video.itens) {
      culto.itens[alvo.index] = itemAlerta(
        `O vídeo "${video.arquivo}" não pôde ser preparado. Prepare o plano novamente.`,
      );
    }
    return { step: 'falhou', percent: undefined, error: motivo };
  }
}

/**
 * Monta um culto novo com a playlist completa, seleciona ele na tela e apaga o anterior. Só não
 * seleciona se outro plano foi preparado depois — a tela fica no mais recente. `pendentes` são as
 * posições que continuam com o separador.
 */
async function recriarCulto(client: HolyricsClient, job: IJob, culto: ICulto, pendentes: number[]): Promise<void> {
  const { signal } = job.controller;
  const anterior = job.dados.holyricsEventId;
  const apagar = (id: string) =>
    client.request('DeleteEvent', { id }).catch((err) => console.error(`Falha ao apagar o evento ${id}:`, err));

  signal.throwIfAborted();
  const { id: novo } = await client.request<{ id: string }>('CreateEvent', { name: culto.eventName });

  const indices = culto.itens.map((_, index) => index).filter((index) => culto.itens[index] !== null);
  // Invertido no envio — ver o comentário de prepararEvento.
  const ordemDeEnvio = [...indices].reverse();
  try {
    await client.request('AddToPlaylist', { items: ordemDeEnvio.map((index) => culto.itens[index]), event_id: novo });
    signal.throwIfAborted();
    if (ultimoPreparado === anterior) {
      await client.request('SetCurrentSchedule', { event_id: novo });
      ultimoPreparado = novo;
    }
  } catch (err) {
    await apagar(novo);
    throw err;
  }

  const preparedManifest = await vincularItens(client, {
    manifest: culto.manifest,
    holyricsEventId: novo,
    eventDateTime: culto.eventDateTime,
    ordens: [indices, ordemDeEnvio],
    tipoDe: (index) => String(culto.itens[index]?.type || ''),
    onProgresso: () => undefined,
  });

  // Grava no mesmo array do resultado do Preparar, que a página pode ainda estar registrando.
  // O separador não é executável: o item só ganha id quando o vídeo entrar no lugar dele.
  for (const index of pendentes) preparedManifest[index] = { ...culto.manifest[index] };
  job.dados.preparedManifest.splice(0, job.dados.preparedManifest.length, ...preparedManifest);
  job.dados.holyricsEventIdAnterior = anterior;
  job.dados.holyricsEventIdsAnteriores = [...(job.dados.holyricsEventIdsAnteriores ?? []), anterior];
  job.dados.holyricsEventId = novo;
  await apagar(anterior);
}

export function iniciarVideos(
  args: ICulto & {
    planUuid: string;
    holyricsEventId: string;
    videos: IVideoNaFila[];
    /** O mesmo array devolvido pelo Preparar — é atualizado a cada vez que o culto é recriado. */
    preparedManifest: IPreparedManifestItem[];
  },
): void {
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
      /** Desfechos que ainda não estão na playlist. */
      let aAplicar: { linha: IVideoPendente; desfecho: Partial<IVideoPendente> }[] = [];
      for (let posicao = 0; posicao < args.videos.length; posicao++) {
        if (job.controller.signal.aborted) return;
        const linha = job.dados.videos[posicao];
        const desfecho = await processarVideo(job, args, args.videos[posicao], linha);
        if (!desfecho) return;
        aAplicar.push({ linha, desfecho });
        const pendentes = args.videos.slice(posicao + 1).flatMap((video) => video.itens.map((alvo) => alvo.index));
        try {
          await recriarCulto(client, job, args, pendentes);
          for (const { linha, desfecho } of aAplicar) Object.assign(linha, desfecho);
          console.log(`Culto recriado (${job.dados.holyricsEventId}): ${JSON.stringify(job.dados.videos)}`);
          aAplicar = [];
        } catch (err) {
          if (job.controller.signal.aborted) return;
          // A próxima recriação leva este vídeo junto; se era o último, fica como falha.
          console.error('Falha ao recriar o culto com o vídeo:', err);
          if (posicao === args.videos.length - 1) {
            const error = 'Não foi possível atualizar o culto no Holyrics. Prepare o plano novamente.';
            for (const { linha } of aAplicar) Object.assign(linha, { step: 'falhou', percent: undefined, error });
          }
        }
        publicar(job);
      }
      job.dados.status = 'done';
      publicar(job);
    })().catch((err) => console.error('Falha no processamento de vídeos:', err));
    await job.execucao;
  });
}
