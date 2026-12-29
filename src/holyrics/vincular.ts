import { HolyricsClient } from '../holyricsClient';
import { IManifestItem, IPreparedManifestItem, IPrepararProgresso } from '../types';
import { IPlaylistEntry, lerPlaylistDoEvento } from './schedule';

/**
 * Casa cada item enviado com o id que ele ganhou na playlist do Holyrics. Lê a playlist do culto
 * selecionado (o evento recém-preparado) e, se não for ele, procura pelo GetSchedules. Casa por
 * posição, conferindo o tipo de cada item — pra nunca executar o item errado.
 */
export async function vincularItens(
  client: HolyricsClient,
  args: {
    manifest: IManifestItem[];
    holyricsEventId: string;
    eventDateTime: string;
    ordens: number[][];
    tipoDe: (index: number) => string;
    onProgresso: (progresso: IPrepararProgresso) => void;
  },
): Promise<IPreparedManifestItem[]> {
  const key = 'vinculo';
  const label = 'Vinculando os itens para executar pela tela';
  args.onProgresso({ key, status: 'running', label });

  let playlist: IPlaylistEntry[] = [];
  try {
    playlist = await lerPlaylistDoEvento(client, args.holyricsEventId, args.eventDateTime);
  } catch (err) {
    console.error('Falha ao ler a playlist após preparar:', err);
  }

  // Mesma quantidade de itens: escolhe a ordem (direta ou invertida) em que mais tipos batem e
  // vincula só as posições cujo tipo bate — um item que o Holyrics reporte com outro tipo fica sem
  // botão, mas não derruba o vínculo dos demais nem arrisca executar o item errado.
  const acertos = (indices: number[]) =>
    indices.filter((index, posicao) => playlist[posicao]?.type === args.tipoDe(index)).length;
  const ordem = args.ordens
    .filter((indices) => indices.length > 0 && indices.length === playlist.length)
    .sort((a, b) => acertos(b) - acertos(a))
    .find((indices) => acertos(indices) * 2 >= indices.length);

  const idPorIndice = new Map<number, string>();
  ordem?.forEach((index, posicao) => {
    if (playlist[posicao]?.type === args.tipoDe(index)) idPorIndice.set(index, String(playlist[posicao].id));
  });

  const semVinculo = ordem ? ordem.length - idPorIndice.size : 0;
  if (ordem && !semVinculo) {
    args.onProgresso({ key, status: 'done', label, detail: `${idPorIndice.size} item(ns) vinculado(s)` });
  } else if (ordem) {
    console.error('Itens com tipo diferente na playlist do Holyrics:', playlist);
    args.onProgresso({
      key,
      status: 'warning',
      label,
      detail: `${idPorIndice.size} item(ns) vinculado(s) · ${semVinculo} sem o botão Executar (tipo diferente no Holyrics)`,
    });
  } else {
    console.error('Playlist do Holyrics não bate com os itens enviados:', playlist);
    args.onProgresso({
      key,
      status: 'warning',
      label,
      detail: playlist.length
        ? 'A playlist do Holyrics não bate com o roteiro enviado — o botão Executar não ficará disponível.'
        : 'Não foi possível ler a playlist do Holyrics — o botão Executar não ficará disponível.',
    });
  }

  return args.manifest.map((item, index) => {
    const holyricsItemId = idPorIndice.get(index);
    return holyricsItemId ? { ...item, holyricsItemId } : { ...item };
  });
}
