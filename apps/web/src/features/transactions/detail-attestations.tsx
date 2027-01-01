import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { HugeiconsIcon } from "@hugeicons/react";
import ArrowDown01Icon from "@hugeicons/core-free-icons/ArrowDown01Icon";
import ArrowLeft01Icon from "@hugeicons/core-free-icons/ArrowLeft01Icon";
import ArrowRight01Icon from "@hugeicons/core-free-icons/ArrowRight01Icon";
import BankIcon from "@hugeicons/core-free-icons/BankIcon";
import Calendar03Icon from "@hugeicons/core-free-icons/Calendar03Icon";
import CheckmarkCircle02Icon from "@hugeicons/core-free-icons/CheckmarkCircle02Icon";
import Camera01Icon from "@hugeicons/core-free-icons/Camera01Icon";
import FileSpreadsheetIcon from "@hugeicons/core-free-icons/FileSpreadsheetIcon";
import InformationCircleIcon from "@hugeicons/core-free-icons/InformationCircleIcon";
import Mail01Icon from "@hugeicons/core-free-icons/Mail01Icon";
import PencilEdit02Icon from "@hugeicons/core-free-icons/PencilEdit02Icon";
import { Array, Option, Predicate } from "effect";
import {
  type ComponentProps,
  type JSX,
  type RefCallback,
  useCallback,
  useMemo,
  useRef,
  useState,
} from "react";
import { presentCanonicalQuery } from "@/transport/canonical-query";
import {
  type CanonicalSuccess,
  type FidyClient,
  userReviewedInterpretation,
} from "@/transport/client";
import { Alert, AlertDescription } from "@/ui/components/alert";
import { Button } from "@/ui/components/button";
import { IconIndicator } from "@/ui/components/icon-indicator";
import { PendingRead } from "@/ui/components/pending-read";
import {
  type AttestationKind,
  type LinkedPair,
  type Transaction,
  type TransactionListRow,
  captureLabels,
} from "./presentation";

type Attestation = CanonicalSuccess<"transactions.listSourceAttestations">["data"][number];

type Icon = ComponentProps<typeof HugeiconsIcon>["icon"];

const attestationPresentations: Readonly<
  Record<AttestationKind, Readonly<{ icon: Icon; title: string }>>
> = {
  manual: { icon: PencilEdit02Icon, title: "La registraste a mano" },
  "statement-line": { icon: FileSpreadsheetIcon, title: "Llegó en un extracto" },
  "notification-email": { icon: Mail01Icon, title: "Llegó en un correo" },
  "receipt-photo": { icon: Camera01Icon, title: "Llegó en la foto de un recibo" },
  "connection-movement": { icon: BankIcon, title: "Llegó desde tu banco" },
};

const presentAttestation = ({
  kind,
  interpretationRevision,
}: Attestation): Readonly<{ icon: Icon; title: string }> =>
  kind === "manual" && interpretationRevision === userReviewedInterpretation
    ? { icon: CheckmarkCircle02Icon, title: "La revisaste y aprobaste" }
    : attestationPresentations[kind];

const listedLabel = (label: string, index: number, locale: string): string =>
  index === 0 ? label : `${label.charAt(0).toLocaleLowerCase(locale)}${label.slice(1)}`;

export const attestationEntryId = "transaction-attestation-entry";

const heading = "De dónde salió";

export const AttestationEntry = ({
  kinds,
  locale,
  disabled,
  onOpen,
}: Readonly<{
  kinds: ReadonlyArray<AttestationKind>;
  locale: string;
  disabled: boolean;
  onOpen: () => void;
}>): JSX.Element => {
  const known = Array.isReadonlyArrayNonEmpty(kinds);
  const list = useMemo(() => new Intl.ListFormat(locale), [locale]);

  const label = known
    ? list.format(kinds.map((kind, index) => listedLabel(captureLabels[kind], index, locale)))
    : heading;

  return (
    <button
      type="button"
      id={attestationEntryId}
      disabled={disabled}
      aria-label={known ? `${heading}: ${label}` : heading}
      data-transaction-slot="transaction-attestation-entry"
      className="flex w-full items-center gap-3 rounded-md bg-muted px-3.5 py-2 text-left hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring active:bg-control-pressed disabled:pointer-events-none disabled:bg-disabled disabled:text-disabled-foreground"
      onClick={onOpen}
    >
      <HugeiconsIcon
        icon={
          known ? attestationPresentations[Array.headNonEmpty(kinds)].icon : InformationCircleIcon
        }
        size={20}
        strokeWidth={1.5}
        aria-hidden="true"
      />
      <span className="min-w-0 flex-1">{label}</span>
      <HugeiconsIcon icon={ArrowRight01Icon} size={20} strokeWidth={1.5} aria-hidden="true" />
    </button>
  );
};

const displayName = ({
  locale,
  type,
  code,
}: Readonly<{ locale: string; type: "language" | "region"; code: string }>): string => {
  const name = Option.fromUndefinedOr(new Intl.DisplayNames(locale, { type }).of(code)).pipe(
    Option.getOrElse(() => code)
  );

  return `${name.charAt(0).toLocaleUpperCase(locale)}${name.slice(1)}`;
};

const technicalFacts = (
  attestation: Attestation,
  locale: string
): ReadonlyArray<Readonly<{ term: string; value: string }>> => [
  {
    term: "Mercado",
    value: displayName({ locale, type: "region", code: attestation.serviceMarket }),
  },
  { term: "Idioma", value: displayName({ locale, type: "language", code: attestation.locale }) },
  { term: "Zona horaria", value: attestation.timeZone },
  { term: "Versión de lectura", value: attestation.interpretationRevision },
];

const TechnicalFacts = ({
  attestation,
  original,
  locale,
}: Readonly<{
  attestation: Attestation;
  original: Option.Option<string>;
  locale: string;
}>): JSX.Element => (
  <details className="group">
    <summary className="mt-1 flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md text-sm font-semibold hover:underline hover:underline-offset-4 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring [&::-webkit-details-marker]:hidden">
      <span>
        Datos técnicos
        {Option.isSome(original) ? (
          <span className="sr-only"> del {original.value.toLowerCase()}</span>
        ) : null}
      </span>
      <HugeiconsIcon
        icon={ArrowDown01Icon}
        size={20}
        strokeWidth={1.5}
        aria-hidden="true"
        className="shrink-0 transition-transform duration-150 group-open:rotate-180 motion-reduce:transition-none"
      />
    </summary>
    <dl className="flex flex-col gap-3 pt-2 text-sm">
      {technicalFacts(attestation, locale).map(({ term, value }) => (
        <div key={term}>
          <dt className="text-muted-foreground">{term}</dt>
          <dd className="wrap-anywhere">{value}</dd>
        </div>
      ))}
    </dl>
  </details>
);

const originalLabel = (
  pair: Option.Option<LinkedPair>,
  { transactionId }: Attestation
): Option.Option<string> =>
  Option.map(
    pair,
    ({ firstTransaction }) => `Original ${firstTransaction.id === transactionId ? 1 : 2}`
  );

const attestationDetail = (
  attestation: Attestation,
  original: Option.Option<string>,
  locale: string
): string => {
  const capturedAt = new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    timeZone: attestation.timeZone,
  }).format(attestation.createdAt.epochMilliseconds);

  const line = Option.map(
    Option.all({
      format: Option.fromUndefinedOr(attestation.sourceFormat),
      row: Option.fromUndefinedOr(attestation.statementRecordNumber),
    }),
    ({ format, row }) => `${format.toUpperCase()}, fila ${row}`
  );

  return Array.getSomes([original, Option.some(capturedAt), line]).join(" · ");
};

type Moment = Readonly<{
  key: string;
  at: number;
  icon: Icon;
  tone: "peach" | "sky";
  title: string;
  detail: string;
  facts: JSX.Element;
}>;

type AttestationHistory = Readonly<{
  row: TransactionListRow;
  attestations: ReadonlyArray<Attestation>;
  pair: Option.Option<LinkedPair>;
}>;

const historyNotes = ({ row, attestations, pair }: AttestationHistory): ReadonlyArray<string> => {
  const explained = Option.isSome(pair);

  const linked =
    explained || Array.dedupe(attestations.map(({ transactionId }) => transactionId)).length > 1;

  const originals = Option.match(pair, {
    onNone: () => [row.transaction],
    onSome: ({ firstTransaction, secondTransaction }) => [firstTransaction, secondTransaction],
  });

  const corrected = originals.some(({ revision }) => revision > 0);
  const uncertain = linked && !explained && !corrected;

  return Array.getSomes([
    Option.some("Viene de dos registros vinculados.").pipe(Option.filter(() => linked)),
    Option.some("Los datos actuales incluyen correcciones tuyas.").pipe(
      Option.filter(() => corrected)
    ),
    Option.some("Los datos actuales pueden incluir correcciones tuyas.").pipe(
      Option.filter(() => uncertain)
    ),
  ]);
};

const AttestationNotes = (history: AttestationHistory): JSX.Element => {
  const notes = historyNotes(history);

  return notes.length > 0 ? (
    <p className="text-sm text-muted-foreground">{notes.join(" ")}</p>
  ) : (
    <></>
  );
};

const Timeline = ({
  row,
  attestations,
  pair,
  locale,
}: AttestationHistory & Readonly<{ locale: string }>): JSX.Element => {
  const occurrence: Moment = {
    key: "occurrence",
    at: row.transaction.occurredAt.epochMilliseconds,
    icon: Calendar03Icon,
    tone: "peach",
    title: row.direction === "inflow" ? "Recibiste el dinero" : "Hiciste el gasto",
    detail: row.dateLabel,
    facts: <></>,
  };

  const moments = [
    occurrence,
    ...attestations.map((attestation): Moment => {
      const original = originalLabel(pair, attestation);

      return {
        key: attestation.id,
        at: attestation.createdAt.epochMilliseconds,
        ...presentAttestation(attestation),
        tone: "sky",
        detail: attestationDetail(attestation, original, locale),
        facts: <TechnicalFacts attestation={attestation} original={original} locale={locale} />,
      };
    }),
  ].toSorted((left, right) => left.at - right.at);

  return (
    <ol className="flex flex-col">
      {moments.map((moment) => (
        <li key={moment.key} className="group/moment relative flex gap-3 pb-7 last:pb-0">
          <span
            aria-hidden="true"
            className="absolute top-[40px] bottom-0 left-[20px] w-px bg-border group-last/moment:hidden"
          />
          <IconIndicator icon={moment.icon} tone={moment.tone} appearance="category" />
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-semibold">{moment.title}</h3>
            <p className="text-sm text-muted-foreground">{moment.detail}</p>
            {moment.facts}
          </div>
        </li>
      ))}
    </ol>
  );
};

type AttestationProps = Readonly<{
  apiClient: FidyClient;
  row: TransactionListRow;
  selectedId: Transaction["id"];
  pair: Option.Option<LinkedPair>;
  locale: string;
}>;

const AttestationRead = ({
  apiClient,
  selectedId,
  focusBack,
  ...presentation
}: AttestationProps & Readonly<{ focusBack: () => void }>): JSX.Element => {
  const [query] = useState(() =>
    apiClient.query("transactions", "listSourceAttestations", {
      params: { id: selectedId },
      timeToLive: "0 millis",
      reactivityKeys: ["transaction-detail"],
    })
  );

  const state = useAtomValue(query).pipe(presentCanonicalQuery);
  const retry = useAtomRefresh(query);

  if (Predicate.isTagged(state, "Ready") && state.value.data.length > 0) {
    const attestations = state.value.data;

    return (
      <div className="flex flex-col gap-4">
        <AttestationNotes {...presentation} attestations={attestations} />
        <Timeline {...presentation} attestations={attestations} />
      </div>
    );
  }

  if (Predicate.isTagged(state, "Initial") || state.waiting) {
    return <PendingRead label="Consultando el origen" />;
  }

  if (
    Predicate.isTagged(state, "Ready") ||
    (Predicate.isTagged(state.failure, "DeclaredFailure") &&
      Predicate.isTagged(state.failure.error, "NotFound"))
  ) {
    return <output className="text-sm">El origen no está disponible.</output>;
  }

  return (
    <div className="flex flex-col items-start gap-3">
      <Alert variant="destructive">
        <AlertDescription>No pudimos consultar el origen.</AlertDescription>
      </Alert>
      <Button
        variant="outline"
        onClick={() => {
          focusBack();
          retry();
        }}
      >
        Reintentar
      </Button>
    </div>
  );
};

const noBackButton = Option.none<HTMLElement>();

export const AttestationView = ({
  identity,
  close,
  onBack,
  ...read
}: AttestationProps &
  Readonly<{ identity: JSX.Element; close: JSX.Element; onBack: () => void }>): JSX.Element => {
  const backButton = useRef(noBackButton);

  const focusOnMount = useCallback<RefCallback<HTMLElement>>((element) => {
    backButton.current = Option.fromNullOr(element);
    element?.focus();
  }, []);

  return (
    <div
      role="presentation"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          onBack();
        }
      }}
    >
      <section
        aria-label={heading}
        data-transaction-slot="transaction-attestations"
        className="flex flex-col"
      >
        <header className="flex items-center justify-between gap-3">
          <div className="-my-1.5 -ml-[12px] flex min-w-0 items-center gap-4">
            <Button
              ref={focusOnMount}
              size="sm"
              variant="ghost"
              aria-label="Volver al detalle"
              onClick={onBack}
            >
              <HugeiconsIcon
                icon={ArrowLeft01Icon}
                className="size-5"
                strokeWidth={1.5}
                aria-hidden="true"
              />
            </Button>
            <h2>{heading}</h2>
          </div>
          {close}
        </header>
        {identity}
        <AttestationRead
          {...read}
          focusBack={() => Option.map(backButton.current, (button) => button.focus())}
        />
      </section>
    </div>
  );
};
