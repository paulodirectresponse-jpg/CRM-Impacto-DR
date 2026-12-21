# Worker local de mensageria

O worker roda no PC, usa uma janela visível do Chromium e guarda a sessão no perfil local fora do repositório. O login é feito manualmente por Paulo. O worker não salva senha, cookie ou token social no Git.

## Preparar

1. Instale as dependências do projeto: `npm install`.
2. Instale o Chromium do Playwright: `npx playwright install chromium`.
3. Copie `.env.example` para `.env`.
4. Defina o mesmo `MESSAGING_WORKER_TOKEN` no ambiente do servidor e no `.env` local. Use um valor aleatório longo; não publique esse valor.
5. Ajuste `CRM_API_BASE` para a origem HTTPS do servidor publicado.
6. Inicie a API com `npm start` no ambiente de hospedagem.
7. No PC, execute `npm run messaging:worker`. Faça login manual nas contas solicitadas na janela visível do Chromium.

## Comportamento

- O worker envia jobs de contato inicial, follow-up e resposta que já estejam na fila do CRM.
- A entrada de DMs do Instagram e Facebook acontece no servidor pelo webhook `dm_received` do Upload-Post. O endpoint precisa estar publicado em HTTPS, e a inscrição, o segredo de assinatura e o token de caminho precisam estar configurados.
- Quando a opção de resposta automática simples está ativa, o servidor avalia a nova mensagem e pode enfileirar uma resposta de baixo risco. O worker envia essa resposta pela mesma fila de saída.
- Uma nova DM cancela follow-ups e respostas de IA que ainda estejam pendentes. A repetição de um webhook já recebido não cancela nem duplica uma resposta enfileirada.
- O worker informa o estado de Instagram e Facebook por heartbeat e processa um job por vez por canal.
- O intervalo e o limite diário são configuráveis por `MESSAGING_MIN_INTERVAL_MS` e `MESSAGING_DAILY_LIMIT`; os valores do exemplo são 60 segundos e 30 envios confirmados por dia.
- Uma entrega incerta fica em estado `unknown` e não é reenviada automaticamente, para evitar duplicação.
- Login necessário, desafio, verificação ou restrição pausam o canal. O worker não tenta contornar esses estados.
- O perfil persistente fica em `MESSAGING_BROWSER_PROFILE` ou numa pasta Vellae no perfil do usuário do sistema.

## Limitações atuais

- O worker de navegador precisa de um PC ligado e de login manual. Hospedar a API não mantém o envio por interface ativo quando o PC está desligado.
- O worker de navegador é experimental; a interface das redes pode mudar. Valide um canal e uma conversa controlada antes de usar a cadência normal.
- A integração oficial suportada do Meta não automatiza DM fria. O adaptador de navegador não contorna login, desafio, CAPTCHA, limite ou restrição e não garante ausência de bloqueios.
- Nenhum login social nem piloto de envio foi feito nesta branch.
