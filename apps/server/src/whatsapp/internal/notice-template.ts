import { Effect } from "effect";
import {
  type ApprovedNoticeTemplate,
  InsightTemplateUnavailable,
  type NoticeTemplateSender,
} from "~/whatsapp/declarations";
import { type OutboundHttpService } from "~/outbound-http/operations";
import { sendKapsoMessage, templateMessage } from "./kapso-client";

export const buildNoticeTemplateSender = (
  input: Readonly<{
    template: ApprovedNoticeTemplate;
    outboundHttp: OutboundHttpService;
  }>
): NoticeTemplateSender => ({
  send: (request) =>
    Effect.gen(function* () {
      const body = yield* templateMessage({
        recipient: request.recipient,
        correlationToken: request.correlationToken,
        template: { name: input.template.name, language: input.template.language, components: [] },
      }).pipe(Effect.mapError((cause) => new InsightTemplateUnavailable({ cause })));

      return yield* sendKapsoMessage({
        outboundHttp: input.outboundHttp,
        businessPhoneNumberId: request.businessPhoneNumberId,
        body,
      });
    }),
});
