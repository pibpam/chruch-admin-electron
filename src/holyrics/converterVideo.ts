import { execFile, spawn } from 'node:child_process';
import { rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

/**
 * Análise e conversão de vídeo com FFmpeg, sem nada de Electron. O Holyrics dá tela preta com
 * alguns formatos (ex.: H.264 de 10 bits), então o vídeo vai pra MP4 H.264 de 8 bits.
 */

const run = promisify(execFile);

/** Arquivo temporário da conversão, ao lado do final (rename não funciona entre discos). */
const SUFIXO_TEMPORARIO = '.convertendo';
/** Marca gravada no convertido, pra o limite de bitrate não reconverter o próprio resultado. */
const TAG = 'church-admin-video:v1';

export interface IFfmpeg {
  ffmpeg: string;
  ffprobe: string;
}

export type TAcaoVideo = 'none' | 'remux' | 'transcode';

export interface IAnaliseVideo {
  acao: TAcaoVideo;
  /** Segundos. */
  duracao: number;
}

/** Nome do arquivo que vai pra playlist: o convertido é sempre .mp4, sem colidir com outro. */
export const nomeFinalVideo = (arquivo: string) =>
  path.extname(arquivo).toLowerCase() === '.mp4' ? arquivo : `${arquivo}.mp4`;

export async function ffmpegDisponivel({ ffmpeg, ffprobe }: IFfmpeg): Promise<boolean> {
  try {
    await run(ffmpeg, ['-version'], { windowsHide: true });
    await run(ffprobe, ['-version'], { windowsHide: true });
    return true;
  } catch (err) {
    console.error('FFmpeg indisponível:', err);
    return false;
  }
}

export async function analisarVideo({ ffprobe }: IFfmpeg, arquivo: string): Promise<IAnaliseVideo> {
  const { stdout } = await run(
    ffprobe,
    ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', arquivo],
    { windowsHide: true },
  );
  const { streams = [], format = {} } = JSON.parse(stdout);
  const video = streams.find((s: { codec_type: string }) => s.codec_type === 'video');
  const audio = streams.find((s: { codec_type: string }) => s.codec_type === 'audio');
  if (!video) throw new Error('Arquivo sem vídeo');

  const formatoOk =
    video.codec_name === 'h264' && video.pix_fmt === 'yuv420p' && video.width <= 1920 && video.height <= 1080;
  const bitrateOk = format.tags?.comment === TAG || Number(video.bit_rate ?? format.bit_rate) <= 5_000_000;
  const nome = arquivo.endsWith(SUFIXO_TEMPORARIO) ? arquivo.slice(0, -SUFIXO_TEMPORARIO.length) : arquivo;
  const embalagemOk = path.extname(nome).toLowerCase() === '.mp4' && (!audio || audio.codec_name === 'aac');

  return {
    acao: !(formatoOk && bitrateOk) ? 'transcode' : !embalagemOk ? 'remux' : 'none',
    duracao: Number(format.duration),
  };
}

function executarFfmpeg(
  { ffmpeg }: IFfmpeg,
  entrada: string,
  saida: string,
  acao: TAcaoVideo,
  duracao: number,
  onPercent: (percent: number) => void,
  signal?: AbortSignal,
): Promise<void> {
  const video =
    acao === 'remux'
      ? ['-c:v', 'copy']
      : [
          '-vf', "scale='min(1920,iw)':'min(1080,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
          '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
          '-crf', '20', '-maxrate', '4500k', '-bufsize', '9000k', '-g', '48',
        ];

  return new Promise((resolve, reject) => {
    const processo = spawn(
      ffmpeg,
      [
        '-y', '-v', 'error', '-nostdin', '-progress', 'pipe:1', '-i', entrada,
        '-map', '0:v:0', '-map', '0:a:0?', ...video,
        '-c:a', 'aac', '-b:a', '192k', '-metadata', `comment=${TAG}`,
        '-write_tmcd', '0', '-movflags', '+faststart', '-f', 'mp4', saida,
      ],
      { windowsHide: true, signal },
    );
    try {
      // Prioridade menor pra não engasgar o que o Holyrics estiver exibindo.
      if (processo.pid) os.setPriority(processo.pid, os.constants.priority.PRIORITY_BELOW_NORMAL);
    } catch {
      /* prioridade é só otimização */
    }

    let erro = '';
    let ultimo = 0;
    let falhaDeExecucao: Error | undefined;
    processo.stderr.on('data', (dados) => {
      erro = (erro + dados).slice(-4000);
    });
    processo.stdout.on('data', (dados) => {
      const trecho = [...String(dados).matchAll(/out_time_us=(\d+)/g)].pop();
      if (!trecho || !(duracao > 0)) return;
      const percent = Math.min(99, Math.floor(Number(trecho[1]) / 1e4 / duracao));
      if (percent > ultimo) onPercent((ultimo = percent));
    });
    processo.on('error', (err) => {
      falhaDeExecucao = err;
    });
    // Só resolve no close: até lá o processo ainda pode estar com o arquivo aberto.
    processo.on('close', (codigo) => {
      if (codigo === 0 && !falhaDeExecucao) resolve();
      else reject(falhaDeExecucao ?? new Error(erro || `FFmpeg saiu com código ${codigo}`));
    });
  });
}

/**
 * Deixa `destino` no formato aceito, a partir de `origem` (podem ser o mesmo arquivo). Só
 * substitui o destino depois de validar a saída. Tenta duas vezes.
 */
export async function converterVideo(
  bins: IFfmpeg,
  origem: string,
  destino: string,
  onPercent: (percent: number) => void = () => undefined,
  signal?: AbortSignal,
): Promise<void> {
  const analise = await analisarVideo(bins, origem);
  if (analise.acao === 'none' && origem === destino) return;

  const temporario = `${destino}${SUFIXO_TEMPORARIO}`;
  const tentativas: TAcaoVideo[] = analise.acao === 'remux' ? ['remux', 'transcode'] : ['transcode', 'transcode'];
  let ultimoErro: unknown;

  for (const acao of tentativas) {
    signal?.throwIfAborted();
    try {
      await rm(temporario, { force: true });
      onPercent(0);
      await executarFfmpeg(bins, origem, temporario, acao, analise.duracao, onPercent, signal);
      const saida = await analisarVideo(bins, temporario);
      if (saida.acao !== 'none') throw new Error('A saída não ficou no formato esperado');
      if (Math.abs(saida.duracao - analise.duracao) > 1) throw new Error('A saída ficou com duração diferente');
      await rename(temporario, destino);
      return;
    } catch (err) {
      ultimoErro = err;
      await rm(temporario, { force: true }).catch((): void => undefined);
      signal?.throwIfAborted();
    }
  }
  throw ultimoErro;
}
