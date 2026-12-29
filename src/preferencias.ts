import { app } from 'electron';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

/** Opções deste computador, guardadas em `<userData>/preferencias.json` — nada vai pro backend. */
interface IPreferencias {
  /** A página oferece preparar quando há um plano disponível. */
  avisoDePlano: boolean;
}

const PADRAO: IPreferencias = { avisoDePlano: true };

const arquivo = () => path.join(app.getPath('userData'), 'preferencias.json');

export function lerPreferencias(): IPreferencias {
  try {
    return { ...PADRAO, ...JSON.parse(readFileSync(arquivo(), 'utf8')) };
  } catch {
    // Ainda sem arquivo (ou corrompido): vale o padrão.
    return { ...PADRAO };
  }
}

export function salvarPreferencias(mudanca: Partial<IPreferencias>): void {
  try {
    writeFileSync(arquivo(), JSON.stringify({ ...lerPreferencias(), ...mudanca }, null, 2));
  } catch (err) {
    console.error('Falha ao salvar as preferências:', err);
  }
}
