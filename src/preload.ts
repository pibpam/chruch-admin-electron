import { contextBridge, ipcRenderer, IpcRendererEvent } from 'electron';
import {
  IConfigurarIntegracaoParams,
  ICatalogUrls,
  ICriarMusicaPendenteResult,
  IEditarMusicaParams,
  IExecutarItemParams,
  IExecutarItemResult,
  IHealthcheckResult,
  IPendingSong,
  IPrepararEventoParams,
  IPrepararEventoResult,
  IPrepararProgresso,
  IPreparacaoStatus,
  IProcessamentoVideos,
} from './types';

/**
 * Ponte exposta pra página do admin web (ver docs/integracao-holyrics.md
 * seção 2). contextIsolation habilitado — a página só enxerga essas funções,
 * nunca o Node/Electron por trás delas.
 */
contextBridge.exposeInMainWorld('holyricsBridge', {
  configurarIntegracao: (dados: IConfigurarIntegracaoParams): Promise<{ status: string }> =>
    ipcRenderer.invoke('holyrics:configurar', dados),

  sincronizarCatalogo: (urlsUpload: ICatalogUrls): Promise<{ status: string }> =>
    ipcRenderer.invoke('holyrics:sincronizar-catalogo', urlsUpload),

  prepararEvento: (params: IPrepararEventoParams): Promise<IPrepararEventoResult> =>
    ipcRenderer.invoke('holyrics:preparar', params),

  /** Passos da preparação em tempo real — devolve a função pra parar de escutar. */
  onPrepararProgresso: (callback: (progresso: IPrepararProgresso) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, progresso: IPrepararProgresso) => callback(progresso);
    ipcRenderer.on('holyrics:preparar:progresso', listener);
    return () => ipcRenderer.removeListener('holyrics:preparar:progresso', listener);
  },

  /** Preparação em andamento/terminada no processo principal — sobrevive a reload da página. */
  statusPreparacao: (): Promise<IPreparacaoStatus | null> => ipcRenderer.invoke('holyrics:preparar:status'),

  aguardarPreparacao: (): Promise<IPrepararEventoResult> => ipcRenderer.invoke('holyrics:preparar:aguardar'),

  descartarPreparacao: (planUuid: string): Promise<void> => ipcRenderer.invoke('holyrics:preparar:descartar', planUuid),

  /** Vídeos baixando/convertendo depois da preparação — devolve a função pra parar de escutar. */
  onVideosProgresso: (callback: (processamento: IProcessamentoVideos) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, processamento: IProcessamentoVideos) => callback(processamento);
    ipcRenderer.on('holyrics:videos:progresso', listener);
    return () => ipcRenderer.removeListener('holyrics:videos:progresso', listener);
  },

  statusVideos: (): Promise<IProcessamentoVideos[]> => ipcRenderer.invoke('holyrics:videos:status'),

  criarMusicasPendentes: (pendentes: IPendingSong[]): Promise<ICriarMusicaPendenteResult[]> =>
    ipcRenderer.invoke('holyrics:criar-pendentes', pendentes),

  /** Aplica no Holyrics a edição pendente de uma música que já existe (EditSong). */
  editarMusica: (edicao: IEditarMusicaParams): Promise<{ status: string }> =>
    ipcRenderer.invoke('holyrics:editar-musica', edicao),

  /** Executa um item da playlist do culto selecionado no Holyrics (MediaPlaylistAction). Recusa se o
   * culto selecionado não for o do plano — nunca troca a seleção. */
  executarItem: (params: IExecutarItemParams): Promise<IExecutarItemResult> =>
    ipcRenderer.invoke('holyrics:executar-item', params),

  statusConexao: (): Promise<IHealthcheckResult> => ipcRenderer.invoke('holyrics:healthcheck'),

  /** Opção do menu Arquivo: a página oferece preparar quando há um plano disponível? */
  avisoDePlanoAtivo: (): Promise<boolean> => ipcRenderer.invoke('app:aviso-de-plano'),

  onAvisoDePlano: (callback: (ativo: boolean) => void): (() => void) => {
    const listener = (_event: IpcRendererEvent, ativo: boolean) => callback(ativo);
    ipcRenderer.on('app:aviso-de-plano:mudou', listener);
    return () => ipcRenderer.removeListener('app:aviso-de-plano:mudou', listener);
  },

  getVersaoApp: (): Promise<string> => ipcRenderer.invoke('app:versao'),

  getNomeComputador: (): Promise<string> => ipcRenderer.invoke('app:nome-computador'),
});
