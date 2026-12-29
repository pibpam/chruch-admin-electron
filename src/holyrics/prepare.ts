import { HolyricsClient } from '../holyricsClient';
import { state } from '../state';
import { itemAlerta } from './alerta';
import { baixarAsset } from './assets';
import { ffmpegDisponivel } from './converterVideo';
import { binariosFfmpeg } from './ffmpeg';
import { cancelarVideos, iniciarVideos, IVideoNaFila, nomeSeparador, registrarPreparado, videoPronto } from './videosPendentes';
import { vincularItens } from './vincular';
import {
  IManifestItem,
  IPrepararEventoItemResult,
  IPrepararEventoParams,
  IPrepararEventoResult,
  IPrepararProgresso,
} from '../types';

/**
 * Traduz um item do nosso manifest (LiturgyManifestItem) pro formato AddItem*
 * que o Holyrics realmente espera (confirmado contra github.com/holyrics/API-Server):
 * arquivo->name, song_id/text_id/script_id->id, verse.text->references.
 * Retorna null se o item não tiver o suficiente pra ser resolvido.
 */
function mapManifestItemToAddItem(item: IManifestItem): Record<string, unknown> | null {
  switch (item.type) {
    case 'title':
      return {
        type: 'title',
        name: item.name || '',
        ...(item.background_color ? { background_color: item.background_color } : {}),
      };

    case 'video':
    case 'image':
    case 'file':
    case 'audio':
      if (!item.arquivo) return null;
      return {
        type: item.type,
        name: item.arquivo,
        // Sempre explícito pra vídeo e áudio — sem isso, um item sem "settings" (nunca mexido no
        // toggle "Repetir em loop") não manda nada pro Holyrics, que cai no próprio default
        // de player em vez de respeitar "não é loop".
        ...(item.type === 'video' || item.type === 'audio'
          ? { settings: { repeat: !!item.settings?.repeat } }
          : {}),
      };

    case 'script':
      if (!item.script_id) return null;
      return { type: 'script', id: item.script_id, description: item.name || item.script_id };

    case 'song':
      if (!item.song_id) return null;
      return { type: 'song', id: item.song_id };

    case 'verse':
      if (!item.text) return null;
      return { type: 'verse', references: item.text, ...(item.version ? { version: item.version } : {}) };

    case 'text':
      if (!item.text_id) return null;
      return { type: 'text', id: item.text_id };

    case 'plain_text':
      return {
        type: 'plain_text',
        name: item.name || '',
        text: item.text || '',
        ...(item.theme ? { theme: item.theme } : {}),
      };

    default:
      return null;
  }
}

const TYPE_LABEL: Record<string, string> = {
  title: 'separador',
  video: 'vídeo',
  image: 'imagem',
  file: 'arquivo',
  audio: 'áudio',
  script: 'script',
  song: 'música',
  verse: 'texto bíblico',
  text: 'template de texto',
  plain_text: 'texto simples',
};

/**
 * Antes da 2.26.0 o Holyrics ignora event_id em AddToPlaylist e edita
 * a playlist selecionada na interface — ou seja, apagaria o culto que está no ar.
 */
async function garantirVersaoComEventId(client: HolyricsClient): Promise<void> {
  const { version } = await client.request<{ version: string }>('GetVersion', {});
  const [major = 0, minor = 0] = version.split('.').map((parte) => parseInt(parte, 10) || 0);
  if (major < 2 || (major === 2 && minor < 26)) {
    throw new Error(
      `O Holyrics ${version} não permite preparar um culto sem tirar do ar o que está selecionado. Atualize para a versão 2.26.0 ou superior.`,
    );
  }
}

/**
 * Ver docs/integracao-holyrics.md seção 7. A cada preparação um Evento novo é criado e a
 * playlist é montada do zero a partir do manifest atual — o holyricsEventId anterior não é
 * reaproveitado (uma tentativa anterior de atualizar a playlist incrementalmente, só
 * removendo/adicionando o que mudou, causou itens duplicados em teste real — revertida).
 *
 * Ordem: `AddToPlaylist` é chamado com os itens em ordem INVERSA à do manifest. Isso é uma
 * correção empírica — a documentação da API (github.com/holyrics/API-Server) diz que os
 * itens são adicionados ao FIM da lista por padrão, o que deveria preservar a ordem do
 * manifest sem precisar inverter nada, mas em teste real (ver feedback do usuário) a ordem
 * no Holyrics saía invertida enviando na ordem direta. Se isso for corrigido/mudar do lado
 * do Holyrics no futuro, ajustar aqui.
 */
export async function prepararEvento(
  params: IPrepararEventoParams,
  onProgresso: (progresso: IPrepararProgresso) => void = () => undefined,
): Promise<IPrepararEventoResult> {
  /** Roda um passo reportando running → done/error. Erro é repassado com a mesma mensagem. */
  async function etapa<T>(key: string, label: string, fn: () => Promise<T>, detalheOk?: (r: T) => string): Promise<T> {
    onProgresso({ key, status: 'running', label });
    try {
      const resultado = await fn();
      onProgresso({ key, status: 'done', label, detail: detalheOk?.(resultado) });
      return resultado;
    } catch (err) {
      onProgresso({ key, status: 'error', label, detail: (err as Error).message });
      throw err;
    }
  }

  const client = new HolyricsClient(state.requireConnection());

  await etapa('pendencias', 'Conferindo músicas novas', async () => {
    const pendencias = params.manifest.filter(
      (item) => !item.hidden && item.type === 'song' && item.musica_id && !item.song_id,
    );
    if (pendencias.length > 0) {
      throw new Error(
        `${pendencias.length} letra(s) nova(s) ainda não foram criadas no Holyrics. Crie-as na tela de Músicas Pendentes antes de preparar.`,
      );
    }
  });

  await etapa('versao', 'Verificando a versão do Holyrics', () => garantirVersaoComEventId(client), () => 'Compatível');

  // A preparação anterior deste plano ainda pode estar processando vídeos: para antes de recomeçar.
  // Se ela já recriou o culto e a página não registrou, o id atual é outro que não o do plano.
  const cancelados = await cancelarVideos(params.planUuid);

  // Sempre cria um evento novo (playlist vazia) em vez de limpar a playlist do anterior —
  // o id novo volta no resultado pra página persistir no lugar do antigo.
  const created = await etapa(
    'evento',
    'Criando o culto no Holyrics',
    () =>
      client.request<{ id: string }>('CreateEvent', {
        name: params.eventName,
        // datetime: '2026-09-16 21:00:00',
      }),
    () => params.eventName,
  );
  const holyricsEventId = created.id;

  const assetsByIndex = new Map(params.assets.map((asset) => [asset.index, asset]));
  const errosDownload = new Map<number, string>();

  // Vídeo que ainda precisa baixar ou converter fica pra depois, sem segurar a preparação.
  const videosNaFila = new Map<string, IVideoNaFila>();
  const videosProntos = new Map<number, string>();
  const videos = params.manifest
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => !item.hidden && item.type === 'video' && item.arquivo);

  if (videos.length > 0) {
    if (await ffmpegDisponivel(binariosFfmpeg())) {
      for (const { item, index } of videos) {
        const asset = assetsByIndex.get(index);
        // Sem arquivo na nuvem: segue pro download abaixo, que já explica o erro.
        if (!asset?.metadata) continue;
        const pronto = await videoPronto(item, asset);
        if (pronto) {
          videosProntos.set(index, pronto);
          continue;
        }
        const arquivo = item.arquivo as string;
        const video = videosNaFila.get(arquivo) ?? { arquivo, asset, itens: [] };
        video.itens.push({ index, item });
        videosNaFila.set(arquivo, video);
      }
    } else {
      onProgresso({
        key: 'conversao',
        status: 'warning',
        label: 'Conversão de vídeos',
        detail: 'Indisponível neste computador — os vídeos vão como estão',
      });
    }
  }
  const emSegundoPlano = new Set([...videosNaFila.values()].flatMap((video) => video.itens.map((i) => i.index)));

  const comArquivo = params.manifest
    .map((item, index) => ({ item, index }))
    .filter(({ item, index }) => !item.hidden && item.arquivo && !emSegundoPlano.has(index) && !videosProntos.has(index));

  if (comArquivo.length > 0) {
    const labelDownload = 'Baixando arquivos de mídia';
    onProgresso({ key: 'downloads', status: 'running', label: labelDownload, detail: `0 de ${comArquivo.length}` });
    let baixados = 0;
    let emCache = 0;
    for (let posicao = 0; posicao < comArquivo.length; posicao++) {
      const { item, index } = comArquivo[posicao];
      const key = `download:${index}`;
      onProgresso({
        key: 'downloads',
        status: 'running',
        label: labelDownload,
        detail: `${posicao + 1} de ${comArquivo.length} · ${item.arquivo}`,
      });
      onProgresso({ key, status: 'running', label: item.arquivo as string, sub: true });
      try {
        const resultado = await baixarAsset(item, assetsByIndex.get(index));
        if (resultado === 'baixado') baixados++;
        else emCache++;
        onProgresso({
          key,
          status: 'done',
          label: item.arquivo as string,
          detail: resultado === 'baixado' ? 'Baixado' : 'Já estava atualizado no computador',
          sub: true,
        });
      } catch (err) {
        errosDownload.set(index, (err as Error).message);
        onProgresso({ key, status: 'error', label: item.arquivo as string, detail: (err as Error).message, sub: true });
      }
    }
    const resumo = [
      baixados ? `${baixados} baixado(s)` : '',
      emCache ? `${emCache} já atualizado(s)` : '',
      errosDownload.size ? `${errosDownload.size} com falha` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    onProgresso({
      key: 'downloads',
      status: errosDownload.size ? 'warning' : 'done',
      label: labelDownload,
      detail: resumo,
    });
  }

  const results: IPrepararEventoItemResult[] = [];
  const resolved: (Record<string, unknown> | null)[] = [];

  for (let index = 0; index < params.manifest.length; index++) {
    const item = params.manifest[index];

    if (item.hidden) {
      results.push({ index, status: 'skipped', message: 'Item oculto' });
      resolved.push(null);
      continue;
    }

    const erroDownload = errosDownload.get(index);
    if (erroDownload) {
      resolved.push(itemAlerta(erroDownload));
      results.push({ index, status: 'error', message: erroDownload });
      continue;
    }

    if (emSegundoPlano.has(index)) {
      resolved.push({ type: 'title', name: nomeSeparador(item.arquivo as string) });
      results.push({ index, status: 'ok' });
      continue;
    }

    const mapped = mapManifestItemToAddItem(item);
    if (!mapped) {
      const mensagem = `Este item de ${TYPE_LABEL[item.type] || item.type} está com informações faltando e não pôde ser montado.`;
      resolved.push(itemAlerta(mensagem));
      results.push({ index, status: 'error', message: mensagem });
      continue;
    }

    const videoConvertido = videosProntos.get(index);
    resolved.push(videoConvertido ? { ...mapped, name: videoConvertido } : mapped);
    results.push({ index, status: 'ok' });
  }

  // resolvedIndexes: índices (em params.manifest) dos itens que entram na playlist, na ordem
  // do manifest. sendOrderIndexes: mesma coisa, mas na ordem em que são de fato enviados pro
  // Holyrics (invertida — ver comentário da função).
  const resolvedIndexes = resolved.map((_, index) => index).filter((index) => resolved[index] !== null);
  const sendOrderIndexes = [...resolvedIndexes].reverse();

  if (sendOrderIndexes.length > 0) {
    const itemsToAdd = sendOrderIndexes.map((index) => resolved[index] as Record<string, unknown>);
    const comAlerta = results.filter((r) => r.status === 'error').length;
    await etapa(
      'playlist',
      'Montando a playlist do culto',
      () => client.request('AddToPlaylist', { items: itemsToAdd, event_id: holyricsEventId }),
      () =>
        `${itemsToAdd.length} item(ns) enviados` + (comAlerta ? ` · ${comAlerta} como alerta de item faltando` : ''),
    );
  }

  // Só no fim, com a playlist já montada: deixa o evento preparado selecionado na interface.
  // Não pode ir antes — durante a montagem o culto selecionado não deve mudar.
  await etapa('selecionar', 'Selecionando o culto na tela do Holyrics', () =>
    client.request('SetCurrentSchedule', { event_id: holyricsEventId }),
  );
  registrarPreparado(holyricsEventId);

  // Snapshot pra lastPreparedManifest: o id que o Holyrics deu a cada item da playlist é o que o
  // botão "Executar" da página usa (MediaPlaylistAction). Lido depois de selecionar, pelo culto
  // selecionado (GetCurrentSchedule) — o GetSchedules por mês nem sempre acha o evento recém-criado.
  // Best-effort: se não der pra vincular, a preparação não falha, só avisa.
  const preparedManifest = await vincularItens(client, {
    manifest: params.manifest,
    holyricsEventId,
    eventDateTime: params.eventDateTime,
    // Ordem do manifest e ordem de envio (invertida) — a playlist pode estar em qualquer uma.
    ordens: [resolvedIndexes, sendOrderIndexes],
    tipoDe: (index) => String((resolved[index] as Record<string, unknown>).type || ''),
    onProgresso,
  });

  // Apaga o evento da preparação anterior só depois do novo estar montado e selecionado —
  // assim nunca se apaga o que está selecionado. Best-effort: se falhar, o novo já está pronto
  // e o antigo só fica sobrando no Holyrics.
  const anteriores = new Set(params.holyricsEventId ? [params.holyricsEventId] : []);
  for (const cancelado of cancelados) {
    for (const id of cancelado.holyricsEventIdsAnteriores ?? []) anteriores.delete(id);
    anteriores.add(cancelado.holyricsEventId);
  }
  anteriores.delete(holyricsEventId);

  if (anteriores.size > 0) {
    const label = 'Removendo a preparação anterior';
    onProgresso({ key: 'limpeza', status: 'running', label });
    let falhou = false;
    for (const id of anteriores) {
      await client.request('DeleteEvent', { id }).catch((err) => {
        console.error('Falha ao apagar o evento anterior no Holyrics:', err);
        falhou = true;
      });
    }
    onProgresso(
      falhou
        ? {
            key: 'limpeza',
            status: 'warning',
            label,
            detail: 'O culto antigo continua na lista do Holyrics — pode ser apagado manualmente.',
          }
        : { key: 'limpeza', status: 'done', label },
    );
  }

  if (videosNaFila.size > 0) {
    // O separador não é executável: o item só ganha id quando o culto for recriado com o vídeo.
    for (const index of emSegundoPlano) preparedManifest[index] = { ...params.manifest[index] };
    iniciarVideos({
      planUuid: params.planUuid,
      holyricsEventId,
      eventName: params.eventName,
      eventDateTime: params.eventDateTime,
      manifest: params.manifest,
      itens: resolved,
      videos: [...videosNaFila.values()],
      preparedManifest,
    });
    onProgresso({
      key: 'videos',
      status: 'done',
      label: 'Vídeos em segundo plano',
      detail: `${videosNaFila.size} vídeo(s) — o culto é recriado a cada um que ficar pronto`,
    });
  }

  return { holyricsEventId, items: results, preparedManifest };
}
