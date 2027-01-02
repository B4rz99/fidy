const requiredTemplates = {
  ProviderLinkReminder: {
    name: "fidy_provider_link_reminder",
    language: "es",
    approval: "approved",
    body: "Tu periodo de prueba de Fidy está por terminar. Entra a app.fidyapp.com y vincula Google o Microsoft para recuperar tu cuenta de Fidy si cambias o pierdes tu WhatsApp.",
  },
  GmailForwardingVerified: {
    name: "fidy_gmail_forwarding_verified",
    language: "es",
    approval: "approved",
    body: "Confirmé la verificación de Gmail. Ahora crea el filtro de tus bancos con el paso 2 de la guía: https://docs.fidyapp.com/correo/gmail",
  },
};

export const requiredNoticeTemplatesJson = JSON.stringify(requiredTemplates);

export const noticeTemplatesJson = JSON.stringify({
  ...requiredTemplates,
  OAuthConnectionExpiring: {
    name: "fidy_oauth_connection_expiring",
    language: "es",
    approval: "approved",
    body: "La conexión de tu agente con Fidy está por vencer. Para reconectarlo, inicia una nueva conexión desde tu agente con https://api.fidyapp.com/mcp.",
  },
  TrialPeriodEnding: {
    name: "fidy_trial_period_ending",
    language: "es",
    approval: "approved",
    body: "Tu periodo de prueba de Fidy termina mañana. Para conservar Pro, suscríbete en https://app.fidyapp.com/upgrade.",
  },
  CaptureNeedsReview: {
    name: "fidy_capture_needs_review",
    language: "es",
    approval: "approved",
    body: "Recibí un correo de tu banco por reenvío automático, pero no pude registrarlo con certeza, así que lo dejé en Por revisar. Escríbeme «¿Qué tengo por revisar?» y lo completamos aquí.",
  },
});
