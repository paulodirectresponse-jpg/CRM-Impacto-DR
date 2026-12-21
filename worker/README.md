# Worker local de mensageria

O worker roda no PC, usa uma janela visível do Chromium e guarda a sessão no perfil local fora do repositório. O login é feito manualmente por Paulo. O worker não salva senha, cookie ou token social no Git.

## Preparar

1. Instale as dependências do projeto: `npm install`.
2. Instale o Chromium do Playwright: `npx playwright install chromium`.
3. Copie `.env.example` para `.env`.
4. Defina o mesmo `MESSAGING_WORKER_TOKEN` no ambiente do servidor e no `.env` local. Use um valor aleatório longo; não publique esse valor.
5. Ajuste `CRM_API_BASE` para a origem do servidor. Em desenvolvimento local, o valor é `http://127.0.0.1:3000`.
6. Inicie a API em um terminal com `npm run dev`.
7. Em outro terminal, execute `npm run messaging:worker`. Faça login manual nas contas que forem solicitadas no Chromium aberto.

## Comportamento

- Verifica o estado de Instagram e Facebook e envia esse heartbeat ao CRM.
- Busca um job por canal e processa um job por vez.
- O intervalo e o limite diário são configuráveis por `MESSAGING_MIN_INTERVAL_MS` e `MESSAGING_DAILY_LIMIT`; os valores do exemplo são 60 segundos e 30 envios confirmados por dia.
- Uma entrega incerta fica em estado `unknown` e não é reenviada automaticamente, para evitar duplicação.
- Login necessário, desafio, verificação ou restrição pausam o canal. O worker não tenta contornar esses estados.
- O perfil persistente fica em `MESSAGING_BROWSER_PROFILE` ou numa pasta Vellae no perfil do usuário do sistema.

Esses limites são controles de operação e não garantem que a plataforma não restrinja a conta. A UI das redes pode mudar; até a revisão visual e a validação controlada, o worker deve ser considerado experimental.

## Limitações atuais

- Esta primeira versão implementa somente fila de saída. A captura automática de respostas recebidas ainda precisa de uma integração de entrada.
- A personalização por IA, regras de resposta e o agendamento completo dos follow-ups ainda não estão ligados ao worker.
- Não há suporte para trocar de conta, esconder automação, resolver CAPTCHA ou ignorar mensagens de bloqueio.
