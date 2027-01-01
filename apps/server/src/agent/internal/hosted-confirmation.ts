import { TranscriptText } from "~/agent/model.pure";

const nonceBytes = 32;

const commandPrefix = "CONFIRMAR ";

const nonceLength = nonceBytes * 2;

const command = new RegExp(`^${commandPrefix}[a-f0-9]{${nonceLength}}$`, "u");

const modelCommand = new RegExp(`\\b${commandPrefix}[a-f0-9]{${nonceLength}}\\b`, "iu");

export const confirmationCommandSql = `(request_text GLOB '${commandPrefix}*' AND length(request_text)=${commandPrefix.length + nonceLength} AND substr(request_text,${commandPrefix.length + 1}) NOT GLOB '*[^a-f0-9]*')`;

export const guardModelConfirmationReply = (text: TranscriptText): TranscriptText =>
  modelCommand.test(text)
    ? TranscriptText.make(
        "No pude preparar esos cambios. Vuelve a pedirlos para revisarlos antes de confirmar."
      )
    : text;

export const isHostedConfirmationAttempt = (text: TranscriptText): boolean => command.test(text);
