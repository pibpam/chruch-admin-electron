import { app, BrowserWindow, shell } from 'electron';
import { appendFileSync, mkdirSync, readFileSync, renameSync, statSync } from 'node:fs';
import path from 'node:path';
import { format } from 'node:util';

/**
 * Registro de tudo o que o app faz, pra depurar no computador da igreja: vai pra
 * `<userData>/logs/churchadmin.log` e, se estiver aberta, pra janela de logs. Tokens e a parte
 * assinada das URLs nunca são gravados.
 */

const TAMANHO_MAXIMO = 10 * 1024 * 1024;
const LINHA_MAXIMA = 20_000;
/** Quanto do fim do arquivo a janela mostra ao abrir. */
const CAUDA = 500_000;

const pasta = () => path.join(app.getPath('userData'), 'logs');
const arquivo = () => path.join(pasta(), 'churchadmin.log');

let janela: BrowserWindow | null = null;
/** Só recebe linhas depois de carregada e com o histórico já na tela. */
let janelaPronta = false;

const semSegredos = (texto: string) =>
  texto
    .replace(/eyJ[\w-]+\.[\w-]+\.[\w-]+/g, '…')
    .replace(/(https?:\/\/[^\s"'?]+)\?[^\s"']+/g, '$1?…')
    .replace(/((?:"token"|\btoken)\s*[:=]\s*)('[^']*'|"[^"]*"|[^\s,&}]+)/gi, '$1…');

const mostrarNaJanela = (texto: string) => {
  if (!janela || !janelaPronta) return;
  janela.webContents.executeJavaScript(`acrescentar(${JSON.stringify(texto)})`).catch((): void => undefined);
};

function gravar(nivel: string, args: unknown[]) {
  let texto = semSegredos(format(...args));
  if (texto.length > LINHA_MAXIMA) texto = `${texto.slice(0, LINHA_MAXIMA)}… (${texto.length} caracteres)`;
  const linha = `${new Date().toLocaleString('pt-BR')} ${nivel} ${texto}\n`;
  // Falha ao gravar o log nunca pode derrubar o app.
  try {
    mkdirSync(pasta(), { recursive: true });
    if ((statSync(arquivo(), { throwIfNoEntry: false })?.size ?? 0) > TAMANHO_MAXIMO) {
      renameSync(arquivo(), `${arquivo()}.anterior`);
    }
    appendFileSync(arquivo(), linha);
  } catch {
    return;
  }
  mostrarNaJanela(linha);
}

/** Passa a gravar tudo o que sai no console do processo principal, além dos erros não tratados. */
export function iniciarLogs() {
  for (const [metodo, nivel] of [['log', 'INFO '], ['info', 'INFO '], ['warn', 'AVISO'], ['error', 'ERRO ']] as const) {
    const original = console[metodo].bind(console);
    console[metodo] = (...args: unknown[]) => {
      original(...args);
      gravar(nivel, args);
    };
  }
  // Monitor: registra sem mudar o que o Electron faz com o erro.
  process.on('uncaughtExceptionMonitor', (err) => gravar('ERRO ', ['Erro não tratado:', err]));
  process.on('unhandledRejection', (motivo) => console.error('Promise rejeitada sem tratamento:', motivo));
  console.log(`ChurchAdmin ${app.getVersion()} iniciado (${process.platform})`);
}

/** Mensagens do console e falhas de carregamento da página do admin. */
export function registrarPagina(pagina: BrowserWindow) {
  pagina.webContents.on('console-message', ({ level, message }) => {
    gravar(level === 'error' ? 'ERRO ' : level === 'warning' ? 'AVISO' : 'INFO ', [`[página] ${message}`]);
  });
  pagina.webContents.on('did-fail-load', (_event, codigo, descricao, url) =>
    console.error(`A página não carregou (${codigo} ${descricao}): ${url}`),
  );
  pagina.webContents.on('render-process-gone', (_event, detalhes) =>
    console.error('A página parou de funcionar:', detalhes),
  );
}

export function abrirJanelaDeLogs() {
  if (janela) {
    janela.show();
    janela.focus();
    return;
  }
  janela = new BrowserWindow({ width: 1100, height: 700, title: 'Logs do ChurchAdmin' });
  janela.setMenu(null);
  janela.on('closed', () => {
    janela = null;
    janelaPronta = false;
  });
  const html = `<!doctype html><meta charset="utf-8"><title>Logs do ChurchAdmin</title>
<body style="margin:0;background:#111;color:#ddd"><pre style="margin:0;padding:12px;font:12px/1.5 monospace;white-space:pre-wrap;word-break:break-all"></pre>
<script>
const pre = document.querySelector('pre');
// Só acompanha o fim se a pessoa não tiver rolado pra cima pra ler.
function acrescentar(texto) {
  const noFim = innerHeight + scrollY >= document.body.scrollHeight - 40;
  pre.append(texto);
  if (noFim) scrollTo(0, document.body.scrollHeight);
}
</script>`;
  void janela.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(html)}`).then(() => {
    let conteudo = '';
    try {
      conteudo = readFileSync(arquivo(), 'utf8').slice(-CAUDA);
    } catch {
      // Ainda sem arquivo.
    }
    janelaPronta = true;
    mostrarNaJanela(conteudo);
  });
}

export const abrirPastaDeLogs = () => {
  mkdirSync(pasta(), { recursive: true });
  void shell.openPath(pasta());
};
