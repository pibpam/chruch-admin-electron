import { app } from 'electron';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { IFfmpeg } from './converterVideo';

/**
 * Empacotado no Windows, o FFmpeg vem do extraResource do forge.config.ts. Sem ele (dev, ou
 * outro sistema), usa o que estiver no PATH.
 */
export function binariosFfmpeg(): IFfmpeg {
  const binario = (nome: string) => {
    const arquivo = process.platform === 'win32' ? `${nome}.exe` : nome;
    const embutido = app.isPackaged
      ? path.join(process.resourcesPath, 'ffmpeg', arquivo)
      : path.join(app.getAppPath(), 'vendor', 'ffmpeg', arquivo);
    return existsSync(embutido) ? embutido : nome;
  };
  return { ffmpeg: binario('ffmpeg'), ffprobe: binario('ffprobe') };
}
