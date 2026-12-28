import { HolyricsClient } from '../holyricsClient';

export interface IPlaylistEntry {
  id: string;
  type?: string;
  name?: string;
}

interface ISchedule {
  media_playlist: IPlaylistEntry[];
  metadata?: { event?: { id?: string | number } | null };
}

/** O Holyrics pode devolver o id do evento como número em um lugar e texto em outro. */
const mesmoEvento = (schedule: ISchedule | null | undefined, eventId: string) =>
  schedule?.metadata?.event?.id !== undefined && String(schedule.metadata.event.id) === String(eventId);

/**
 * Lê a playlist de mídia de um evento específico sem mexer no culto selecionado na interface
 * do Holyrics — GetMediaPlaylist não aceita event_id e só lê o que está selecionado, e
 * SetCurrentSchedule não pode ser chamado na preparação (trocaria o culto em andamento).
 * GetSchedules é por mês, então procura no mês do evento e, se não achar (evento criado sem
 * datetime cai na data de criação), no mês atual.
 */
async function getEventMediaPlaylist(
  client: HolyricsClient,
  eventId: string,
  eventDateTime: string,
): Promise<IPlaylistEntry[]> {
  const [ano, mes] = eventDateTime.split('-').map(Number);
  const agora = new Date();
  const meses = [
    { year: ano, month: mes },
    { year: agora.getFullYear(), month: agora.getMonth() + 1 },
  ].filter((m, i, arr) => m.year && m.month && arr.findIndex((o) => o.year === m.year && o.month === m.month) === i);

  for (const { year, month } of meses) {
    const schedules = await client.request<ISchedule[]>('GetSchedules', { month, year });
    const schedule = schedules.find((s) => mesmoEvento(s, eventId));
    if (schedule) return schedule.media_playlist ?? [];
  }

  throw new Error('Não foi possível encontrar o evento no Holyrics para atualizar a playlist.');
}

/** Playlist do evento: pelo culto selecionado, se for ele; senão, pelo GetSchedules. */
export async function lerPlaylistDoEvento(
  client: HolyricsClient,
  eventId: string,
  eventDateTime: string,
): Promise<IPlaylistEntry[]> {
  const resposta = await client.request<ISchedule | ISchedule[]>('GetCurrentSchedule', {});
  const atual = Array.isArray(resposta) ? resposta[0] : resposta;
  return mesmoEvento(atual, eventId)
    ? atual.media_playlist ?? []
    : getEventMediaPlaylist(client, eventId, eventDateTime);
}
