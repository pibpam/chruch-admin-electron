# Ações do Holyrics usadas pelo app

Lista de **todas** as ações da API do Holyrics que este app chama, e o que cada uma faz aqui.
Nenhuma outra ação deve ser chamada sem antes entrar nesta lista.

- Referência oficial: https://github.com/holyrics/API-Server (README.md)
- Todas as chamadas passam por `HolyricsClient.request` ([src/holyricsClient.ts](src/holyricsClient.ts)):
  `POST http://[ip]:[porta]/api/{Ação}?token=...`, com os parâmetros no corpo em JSON.
- **Plan** = a ação exige assinatura do Holyrics Plan.
  **Permissão avançada** = é preciso liberar no Holyrics, em *menu arquivo > configurações > avançado > javascript > configurações > permissões avançadas*.

> **Mantenha este arquivo atualizado.** Sempre que uma ação for adicionada, removida ou mudar de
> uso no código (`client.request('...')`), atualize a tabela e a seção do fluxo correspondente.

## Resumo

| Ação | Versão mín. | Requisitos | Onde | Efeito no Holyrics |
| --- | :---: | --- | --- | --- |
| `GetVersion` | 2.22.0 | — | healthcheck, preparar | Leitura |
| `GetHolyricsPlanInfo` | 2.28.0 | — | healthcheck | Leitura |
| `GetAPIServerInfo` | 2.26.0 | — | healthcheck | Leitura |
| `GetSongs` | 2.21.0 | — | sincronizar catálogo | Leitura |
| `GetLyrics` | 2.19.0 | — | sincronizar catálogo | Leitura |
| `GetTexts` | 2.21.0 | — | sincronizar catálogo | Leitura |
| `GetThemes` | 2.27.0 | — | sincronizar catálogo | Leitura |
| `GetScripts` | 2.21.0 | — | sincronizar catálogo | Leitura |
| `GetBackgrounds` | 2.19.0 | — | sincronizar catálogo | Leitura |
| `GetSongGroups` | 2.24.0 | — | sincronizar catálogo | Leitura |
| `GetBibleVersionsV2` | 2.23.0 | — | sincronizar catálogo | Leitura |
| `GetSchedules` | 2.19.0 (`metadata.event` 2.25.0) | — | preparar e vídeos (reserva) | Leitura |
| `GetCurrentSchedule` | 2.19.0 (`metadata.event` 2.25.0) | — | preparar, vídeos, executar item | Leitura |
| `CreateSong` | — | Plan + permissão avançada | criar músicas pendentes | Cria música |
| `EditSong` | 2.25.0 | Plan + permissão avançada | editar música | **Recria os slides** e troca título/artista |
| `CreateEvent` | — | Plan + permissão avançada | preparar e vídeos | Cria evento |
| `AddToPlaylist` | 2.20.0 (`event_id` 2.26.0) | Plan (com `event_id`) | preparar e vídeos | Adiciona itens à playlist do evento |
| `SetCurrentSchedule` | 2.26.0 | Plan | preparar e vídeos | **Troca o culto selecionado na interface** |
| `DeleteEvent` | — | Plan + permissão avançada | preparar e vídeos | **Apaga evento** |
| `MediaPlaylistAction` | 2.19.0 | — | executar item | **Exibe o item da playlist no telão** |

## Por fluxo

### Healthcheck — `statusConexao` ([src/holyrics/healthcheck.ts](src/holyrics/healthcheck.ts))
IPC `holyrics:healthcheck`. Só leitura, em paralelo:
- `GetVersion`: versão do Holyrics em execução.
- `GetHolyricsPlanInfo`: tipo da assinatura (Plan).
- `GetAPIServerInfo`: se o API Server local está habilitado (`enabled_local`).

### Sincronizar catálogo — `sincronizarCatalogo` ([src/holyrics/catalog.ts](src/holyrics/catalog.ts))
IPC `holyrics:sincronizar-catalogo`. Só leitura. O resultado vai para o `state.catalogoLocal` e para o S3.
- `GetSongs` (`fields: id,title,artist,author,key,bpm,groups,extras`): músicas, sem a letra.
- `GetLyrics` (`id`): uma chamada por música, até 5 ao mesmo tempo, depois do `GetSongs`. Guarda o
  `text` de cada slide em `slides`, com as quebras de linha padronizadas em `\n` e sem os slides ou
  linhas que começam com `//`, e em `slides_original` com as `//` (usado pelo editor da letra). Se a
  chamada falhar, a sincronização não falha, e a música é salva sem `slides`.
- `GetTexts` (`fields: id,title,folder,slides`): textos.
- `GetThemes`: temas.
- `GetScripts`: scripts.
- `GetBackgrounds`: temas e planos de fundo.
- `GetSongGroups`: grupos de música.
- `GetBibleVersionsV2`: versões da Bíblia. `GetBibleVersions` está deprecated.

### Criar músicas pendentes — `criarMusicasPendentes` ([src/holyrics/pendingSongs.ts](src/holyrics/pendingSongs.ts))
IPC `holyrics:criar-pendentes`.
- `CreateSong` (`title`, `artist`, `slides`, `extras.musica_id`): cria a música. Se o catálogo local já
  tem uma música com o mesmo `extras.musica_id`, reaproveita essa e não cria de novo.

### Editar música — `editarMusica` ([src/holyrics/pendingSongs.ts](src/holyrics/pendingSongs.ts))
IPC `holyrics:editar-musica`. Chamado pela página na preparação do plano (antes de `prepararEvento`),
uma vez por música com edição de letra pendente, e pela lista de músicas pendentes.
- `EditSong` (`id`, `title`, `artist`, `slides`): recria todos os slides da música com o texto editado,
  que já traz as anotações `//` mantidas pelo editor. Descrição, tradução e plano de fundo por slide e a
  ordem (`order`) não são enviados. Se falhar, a página registra aviso e a música segue como estava.

### Preparar — `prepararEvento` ([src/holyrics/prepare.ts](src/holyrics/prepare.ts))
IPC `holyrics:preparar`. Monta um evento novo sem alterar o culto selecionado na interface enquanto
a playlist está sendo montada. Só no final o evento novo passa a ser o selecionado.
1. `GetVersion`: bloqueia a preparação se o Holyrics for anterior à 2.26.0, porque essas versões
   ignoram `event_id` e editariam a playlist selecionada.
2. `CreateEvent` (`name`): **sempre** cria um evento novo. O id novo é devolvido em `holyricsEventId`.
3. `AddToPlaylist` (`items`, `event_id`): adiciona todos os itens à playlist do evento novo,
   em ordem inversa à do manifest (correção empírica, ver o comentário no código). Itens de
   vídeo e áudio vão sempre com `settings.repeat` (o "Repetir em loop" do plano, `false` se não
   marcado). Vídeo que ainda precisa baixar ou converter entra como separador
   (`type: title`, `⏳ Preparando: <arquivo>`) e o culto é recriado depois (ver "Vídeos em segundo plano").
   Vídeo convertido que não era `.mp4` vai com o nome `<arquivo>.mp4`.
4. `SetCurrentSchedule` (`event_id`): deixa o evento novo selecionado na interface.
5. `GetCurrentSchedule` (`{}`): relê a playlist do culto selecionado (o evento novo, conferido
   pelo `metadata.event.id`) para guardar no snapshot o id que o Holyrics deu a cada item — é esse
   id que o "Executar item" usa. Se o selecionado não for o evento novo, procura com `GetSchedules`
   (`month`, `year`) pelo `metadata.event.id`. Os itens são casados por posição, conferindo o tipo;
   item com tipo diferente fica sem vínculo. Se falhar, a preparação não falha, só avisa no log.
6. `DeleteEvent` (`id`): apaga o evento da preparação anterior (`params.holyricsEventId`, ou o
   recriado pelos vídeos que a página ainda não registrou). Se
   falhar, a preparação não falha, e o evento antigo fica sobrando no Holyrics.

Regra: **não** chamar `SetCurrentSchedule` antes do passo 4, nem `GetMediaPlaylist` na preparação.
`GetMediaPlaylist` não aceita `event_id` e lê a playlist do culto selecionado.

### Vídeos em segundo plano — `iniciarVideos` ([src/holyrics/videosPendentes.ts](src/holyrics/videosPendentes.ts))
Começa no fim do Preparar. Um vídeo por vez: baixa e converte (FFmpeg). A cada vídeo que termina,
o culto é **recriado** (trocar o item não atualizava a mídia):
1. `CreateEvent` (`name`): evento novo, com o mesmo nome.
2. `AddToPlaylist` (`items`, `event_id`): a playlist completa, com os vídeos no lugar dos
   separadores dos que já terminaram (ou um alerta `plain_text` no lugar do que falhou), na mesma
   ordem de envio do Preparar. Os que faltam continuam como separador.
3. `SetCurrentSchedule` (`event_id`): seleciona o evento novo, mesmo que o operador tenha
   escolhido outro culto no Holyrics. Só não seleciona se o app preparou outro plano depois.
4. `GetCurrentSchedule` / `GetSchedules`: relê a playlist e guarda os ids novos dos itens.
5. `DeleteEvent` (`id`): apaga o evento anterior. O id novo vai pra página gravar no plano.

Se os passos 2 ou 3 falharem, o evento novo é apagado e o anterior fica como estava; a recriação do
próximo vídeo leva o que faltou. Alterações
feitas à mão no evento antigo, direto no Holyrics, se perdem na recriação.

Um Preparar novo do mesmo plano cancela o processamento anterior. Sem FFmpeg no computador, os vídeos
vão direto pra playlist como estão.

Regra: não condicionar a seleção ao `GetCurrentSchedule` — em uso real o culto recriado ficou sem seleção.

### Executar item — `executarItem` ([src/holyrics/executeItem.ts](src/holyrics/executeItem.ts))
IPC `holyrics:executar-item`. O operador executa um item do plano (`holyricsEventId` do plano e
`holyricsItemId` do item em `lastPreparedManifest`) na playlist do culto selecionado no Holyrics.
Recusa se houver uma preparação rodando neste computador.
1. `GetCurrentSchedule` (`{}`): lê o culto selecionado na interface. Se o `metadata.event.id` não
   for o `holyricsEventId` do plano, **bloqueia** com erro. Se o `holyricsItemId` não estiver na
   `media_playlist`, também bloqueia e pede para preparar de novo.
2. `MediaPlaylistAction` (`id`): executa o item. Devolve o `name` dele na `media_playlist`.

Regra: **não** chamar `SetCurrentSchedule` aqui. Trocar o culto selecionado tiraria do ar o que
está sendo exibido; quem escolhe o culto é o operador, no próprio Holyrics.
