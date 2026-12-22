# Notificações Web Push do CRM

O CRM pode avisar este navegador quando uma DM nova chega pelo webhook. A notificação não inclui o conteúdo da conversa; ao tocar nela, o sistema abre a Inbox.

## Requisitos para ativar

1. O CRM deve estar publicado em HTTPS.
2. No Firebase Console do projeto usado pelo CRM, habilite o Firebase Cloud Messaging / FCM Registration API e configure uma chave Web Push (VAPID) em **Project settings → Cloud Messaging**.
3. Configure `FIREBASE_WEB_PUSH_VAPID_KEY` no ambiente do servidor. A chave VAPID pública pode ser entregue ao navegador pela rota autenticada do próprio CRM.
4. A credencial de serviço Firebase do servidor precisa apontar para o mesmo projeto e ter permissão para enviar mensagens pelo Firebase Cloud Messaging.
5. O webhook de DMs do Upload-Post precisa estar configurado e funcionando. O push só é disparado após uma mensagem nova ser registrada no CRM.
6. Abra **Configurações** em cada navegador e clique em **Ativar neste dispositivo**, aceitando a permissão do navegador.

## O que esta função faz

- Guarda o token de cada navegador no Firestore, associado ao usuário autenticado.
- Envia um aviso genérico para os dispositivos inscritos quando chega uma DM não duplicada.
- Remove automaticamente tokens que o Firebase informa como inválidos.
- Permite desativar o dispositivo pela própria tela de Configurações.
- O clique na notificação abre a Inbox.

## Limites

- A etapa de credenciais permanece pendente até a configuração real no Firebase e no host.
- O aviso depende de o host estar ativo e receber o webhook; esta função não substitui a conexão do canal nem o worker local necessário para enviar respostas nas redes sociais.
- A inscrição é separada por navegador e precisa de permissão de notificação.
