# Recebimento de relatórios do Polaris

O serviço recebe o relatório de travamento quando alguém decide enviá-lo. Ele usa uma lista de contas de teste, grava no Cloud Storage e controla o limite no Firestore. O envio precisa do token de identidade Google com a audiência do serviço. A gravação usa a identidade do Cloud Run e o bucket fica privado.

## Configuração no projeto POLARIS

1. Crie um **cliente OAuth do tipo Aplicativo da Web** no mesmo projeto Google Cloud do cliente Android existente. Copie somente o ID do cliente OAuth Web. O tipo Web fornece a audiência do token Google validado pelo serviço. Se a tela de consentimento estiver em teste, inclua as contas de teste quando o console exigir.
2. Ative Cloud Run, Cloud Build, Artifact Registry, Cloud Storage e Firestore. Crie o banco Firestore padrão em modo nativo. Crie um bucket privado de nome exclusivo com acesso uniforme e prevenção de acesso público. Crie uma regra de ciclo de vida de 30 dias para o prefixo `polaris-crashes/`. Se quiser exclusão sem janela adicional de restauração, confira a política de exclusão reversível do bucket.
3. Crie uma conta de serviço para o Cloud Run. Dê a ela `roles/storage.objectCreator` no bucket e `roles/datastore.user` para usar o Firestore. Dê a quem vai investigar os relatórios acesso de leitura ao bucket. A autenticação do serviço no Google Cloud usa a identidade da conta anexada ao Cloud Run.
4. Publique este diretório como serviço Node.js 24 no Cloud Run. Configure `GOOGLE_WEB_CLIENT_ID`, `CRASH_REPORTS_BUCKET` e `CRASH_REPORTS_ALLOWED_EMAILS` com as contas Gmail ou Google Workspace autorizadas, separadas por vírgulas. Configure tempo limite de 20 segundos e limite inicial de duas instâncias. Para o app acessar, a invocação do Cloud Run precisa aceitar tráfego sem credencial IAM do Google Cloud. O próprio endpoint verifica o token de login Google e a lista de contas.
5. No Firestore, configure TTL no campo `expiresAt` dos grupos `crash_reports` e `crash_report_quotas`. O serviço já atribui expiração a esses registros. Configure alertas de orçamento.

Para colocar a rota atrás do Cloud Armor, crie um balanceador de carga HTTPS com NEG sem servidor apontado para o Cloud Run. Associe ao backend uma política Cloud Armor e comece com uma regra de 20 requisições por IP a cada 60 segundos para `POST /v1/reports`, com HTTP 429 no excesso. Confira o efeito em modo de prévia antes de aplicar. Restrinja a entrada do Cloud Run a tráfego interno e do balanceador e desabilite a URL padrão. Use o endereço HTTPS do balanceador no Android. A regra de borda lida com rajadas de requisições. As cotas do serviço limitam a quantidade de relatórios gravados.

## Integração Android

Para habilitar o botão na compilação Android, configure `polaris.crashEndpoint` com a URL HTTPS do serviço terminada em `/v1/reports` e `polaris.crashGoogleClientId` com o ID OAuth Web. Os dois valores podem ser passados como propriedades Gradle `-P`. A opção de salvar uma cópia fica disponível em todas as compilações.

O app pede consentimento antes do envio e usa o login Google para obter um ID token para o cliente OAuth Web. A conta deve estar na lista de teste. O app pode começar com a mesma conta que o usuário usa para a sincronização. O token de acesso do Drive tem outra finalidade e não é aceito no endpoint.

Envie `POST /v1/reports` com os cabeçalhos `Authorization: Bearer <id-token>`, `Idempotency-Key: <UUID v4 ou v8>` e `Content-Type: text/plain; charset=utf-8`. O corpo contém somente o relatório resumido que o Polaris salvou. Reutilize a mesma chave e o mesmo corpo em novas tentativas de um relatório. O servidor aceita até 128 KiB e reinicia as cotas de 3 relatórios por conta e 100 no total à meia-noite UTC.

- `202` confirma gravação ou repetição de um envio já gravado.
- `401` pede uma identidade Google válida. `403` indica conta fora da lista.
- `409` indica que a chave já foi usada com conteúdo diferente.
- `429` informa quando tentar novamente no cabeçalho `Retry-After`.
- `503` permite tentar novamente com a mesma chave e o mesmo corpo.

Um relatório ocupa uma vaga na cota quando o Firestore reserva o envio. Se o armazenamento falhar depois disso, uma nova tentativa com a mesma chave usa a reserva existente.

Execute `npm ci` e `npm test` para validar localmente. Os testes usam um servidor HTTP local e simulam os serviços Cloud.
