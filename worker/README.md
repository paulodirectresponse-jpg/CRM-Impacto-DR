# Worker local de mensageria

O worker roda no PC com uma janela visível do Chromium. Ele mantém a sessão local e processa envios enfileirados. Paulo faz o login manualmente; senhas, cookies e tokens sociais não são gravados no Git.

## Preparar

1. Instale as dependências: `npm install`.
2. Instale o Chromium do Playwright: `npx playwright install chromium`.
3. Copie `.env.example` para `.env`.
4. Configure o mesmo `MESSAGING_WORKER_TOKEN` no servidor e no ambiente local.
5. Ajuste `CRM_API_BASE` para a origem HTTPS da aplicação publicada.
6. Inicie a API no ambiente de hospedagem.
7. Execute `npm run messaging:worker` no PC e faça login manualmente nas contas solicitadas.

## Comportamento

- O worker envia contatos iniciais, follow-ups e respostas que já estejam na fila do CRM.
- A entrada de DMs do Instagram e Facebook chega ao servidor pelo webhook `dm_received` do Upload-Post. O endpoint precisa de HTTPS, inscrição no Upload-Post e segredos configurados.
- As sugestões e classificações da Inbox são processadas online pelo servidor usando o provedor escolhido em Configurações. A chave `GEMINI_API_KEY` ou `OPENAI_API_KEY` fica apenas no ambiente do servidor; nunca no navegador nem no worker.
- A Gemini API pode oferecer cota gratuita limitada, sujeita a limites variáveis. No plano gratuito, o conteúdo enviado pode ser usado para melhorar produtos; com faturamento ativo, a chamada pode ser cobrada. A assinatura Google AI Pro não configura automaticamente a chave nem a cobrança da API; confirme os recursos e a cota vinculados ao projeto no AI Studio.
- A resposta automática vem desligada por padrão. Quando ativada, só casos simples passam pelo filtro de segurança e entram na fila; decisões comerciais ficam para Paulo.
- O worker local continua necessário para enviar DMs por interface. Se o PC ou o worker estiver desligado, o processamento online da IA ainda pode funcionar, mas o envio enfileirado aguarda.
- O intervalo e o limite diário são configuráveis por `MESSAGING_MIN_INTERVAL_MS` e `MESSAGING_DAILY_LIMIT`; os valores de exemplo são 60 segundos e 30 envios confirmados por dia.
- Uma entrega incerta fica como `unknown` e não é repetida automaticamente.
- Login necessário, desafio, verificação ou restrição pausam o canal. O worker não tenta contornar esses estados.

## Limitações atuais

- Para entrada de DMs e processamento da IA, a API hospedada precisa estar disponível. Para enviar mensagens pela interface, o PC precisa estar ligado e autenticado.
- O worker de navegador é experimental; a interface das redes pode mudar. Faça um piloto controlado por canal.
- A integração oficial suportada do Meta não automatiza DM fria. O adaptador de navegador não contorna login, desafio, CAPTCHA, limite ou restrição e não garante ausência de bloqueios.
- Nenhum login social nem piloto de envio foi feito nesta branch.
