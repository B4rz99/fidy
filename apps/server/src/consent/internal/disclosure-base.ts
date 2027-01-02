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
    revision: "policy-2027-01-01-withdrawal-erasure",
    contentSha256: "f7c07fd0959143ddc75453922520a252c21ca2139a2a3515592931f007b01339",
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
