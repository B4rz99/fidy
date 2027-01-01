import type { DisclosureSnapshot } from "~/consent/model.pure";

type DisclosureFacts = typeof DisclosureSnapshot.Encoded;

export const controllerDisclosureFacts: Pick<
  DisclosureFacts,
  "serviceMarket" | "locale" | "policy"
> = {
  serviceMarket: "CO",
  locale: "es-CO",
  policy: {
    publicUrl: "https://app.fidyapp.com/politica",
    revision: "policy-2026-12-28-openai-receipts",
    contentSha256: "6424a4d03be7a63476497c11fffd231b3343fe6b2c972536538ca9f18ec8651a",
  },
};

export const accountProcessingFacts: Omit<DisclosureFacts, "revision" | "contentSha256" | "text"> =
  {
    ...controllerDisclosureFacts,
    purposes: [
      "Crear, autenticar, administrar y proteger la cuenta",
      "Registrar, organizar, consultar y presentar las finanzas personales",
      "Procesar correos financieros reenviados y conservar sus originales hasta 90 días",
      "Conservar indefinidamente muestras estructurales solo después de anonimización y aprobación humana",
      "Responder instrucciones y producir tableros, resúmenes e insights",
      "Entregar comunicaciones del servicio expresamente autorizadas",
      "Prevenir abuso e incidentes y cumplir obligaciones legales",
    ],
    dataCategories: [
      "Datos de identidad y contacto",
      "Mensajes, instrucciones y archivos",
      "Datos financieros suministrados por la persona usuaria",
      "Metadatos técnicos y de seguridad",
    ],
    duration:
      "Mientras la persona use Fidy o hasta que revoque su autorización, salvo los plazos legales aplicables.",
    revocationMethod: "Solicitar la revocación o supresión escribiendo a obarboza@fidyapp.com.",
  };
