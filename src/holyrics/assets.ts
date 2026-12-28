import fs from 'node:fs/promises';
import { fileExists, getMediaFilePath } from '../mediaPaths';
import { IManifestAsset, IManifestItem } from '../types';

/** O etag conhecido de um arquivo fica num .etag ao lado dele. */
export async function temEtag(filePath: string, etag: string): Promise<boolean> {
  const conhecido = await fs.readFile(`${filePath}.etag`, 'utf8').catch((): null => null);
  return conhecido === etag && (await fileExists(filePath));
}

export const gravarEtag = (filePath: string, etag: string) => fs.writeFile(`${filePath}.etag`, etag);

/**
 * Baixa o asset referenciado pro disco local (pasta que o Holyrics também usa,
 * ver mediaPaths.ts), rebaixando só se o etag mudou desde a última vez.
 */
export async function baixarAsset(
  item: IManifestItem,
  asset?: IManifestAsset,
  signal?: AbortSignal,
): Promise<'baixado' | 'em-cache'> {
  if (!asset?.metadata) {
    throw new Error(`O arquivo "${item.arquivo}" não foi encontrado. Reanexe-o na tela do plano.`);
  }

  const filePath = await getMediaFilePath(item.type, item.arquivo as string);
  if (await temEtag(filePath, asset.metadata.etag)) return 'em-cache';

  const semInternet = (err: unknown): never => {
    console.error(`Falha de rede ao baixar "${item.arquivo}":`, err);
    throw new Error(`Sem conexão com a internet para baixar o arquivo "${item.arquivo}".`);
  };
  const response = await fetch(asset.metadata.url, { signal }).catch(semInternet);
  if (!response.ok) {
    console.error(`Falha ao baixar "${item.arquivo}" (HTTP ${response.status})`);
    throw new Error(`Não foi possível baixar o arquivo "${item.arquivo}".`);
  }
  const buffer = Buffer.from(await response.arrayBuffer().catch(semInternet));

  // Grava num temporário: um download interrompido não pode parecer um arquivo pronto.
  const temporario = `${filePath}.baixando`;
  await fs
    .writeFile(temporario, buffer)
    .then(() => fs.rename(temporario, filePath))
    .catch(async (err) => {
      console.error(`Falha ao gravar "${filePath}":`, err);
      await fs.rm(temporario, { force: true }).catch((): void => undefined);
      throw new Error(`Não foi possível salvar "${item.arquivo}" na pasta de mídia do Holyrics (${filePath}). Verifique o espaço em disco e as permissões da pasta.`);
    });
  await gravarEtag(filePath, asset.metadata.etag);
  return 'baixado';
}
