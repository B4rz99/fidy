import { Option, Predicate } from "effect";

const implementsContract = <Contract>(double: unknown): double is Contract =>
  Predicate.isObject(double);

export const standIn = <Contract>(double: unknown): Contract => {
  if (implementsContract<Contract>(double)) return double;

  throw new Error("A platform stand-in must be an object");
};

type StoredObject = Readonly<{
  key: string;
  bytes: Uint8Array<ArrayBuffer>;
  size: number;
  etag: string;
  customMetadata: Readonly<Record<string, string>>;
  checksums: Readonly<Partial<Record<"sha256", ArrayBuffer>>>;
}>;

type Payload = string | ArrayBuffer | Uint8Array;

type PutOptions = Partial<
  Readonly<{
    onlyIf: Readonly<Partial<Record<"etagMatches" | "etagDoesNotMatch", string>>>;
    sha256: string | ArrayBuffer;
    customMetadata: Readonly<Record<string, string>>;
  }>
>;

type Written = Option.Option<StoredObject>;

type Write = () => Promise<Written>;

type Readable = StoredObject &
  Readonly<{
    body: ReadableStream;
    arrayBuffer: () => Promise<ArrayBuffer>;
    text: () => Promise<string>;
  }>;

export type MemoryBucket = Readonly<{
  binding: R2Bucket;
  objects: ReadonlyMap<string, StoredObject>;
  text: (key: string) => Option.Option<string>;
  onPut: (handle: (write: Write, key: string) => Promise<Written>) => void;
}>;

const bytesOf = (value: Payload): Uint8Array<ArrayBuffer> => {
  if (Predicate.isString(value)) return new TextEncoder().encode(value);

  return Predicate.isUint8Array(value) ? Uint8Array.from(value) : new Uint8Array(value);
};

const digestOf = (bytes: Uint8Array): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(new Bun.CryptoHasher("sha256").update(bytes).digest());

const hexOf = (digest: string | ArrayBuffer): string =>
  Predicate.isString(digest) ? digest : new Uint8Array(digest).toHex();

const conditionHolds = (
  current: Option.Option<StoredObject>,
  { etagMatches, etagDoesNotMatch }: NonNullable<PutOptions["onlyIf"]>
): boolean => {
  if (etagDoesNotMatch === "*") return Option.isNone(current);

  return (
    etagMatches === undefined || Option.exists(current, (object) => object.etag === etagMatches)
  );
};

const readable = (object: StoredObject): Readable => ({
  ...object,
  body: new Blob([object.bytes]).stream(),
  arrayBuffer: () => Promise.resolve(Uint8Array.from(object.bytes).buffer),
  text: () => Promise.resolve(new TextDecoder().decode(object.bytes)),
});

type Part = Readonly<{ partNumber: number }>;

type UploadOptions = Readonly<Partial<{ customMetadata: Readonly<Record<string, string>> }>>;

type Upload<Landed> = Readonly<{
  key: string;
  uploadId: string;
  uploadPart: (partNumber: number, value: Payload) => Promise<Part>;
  complete: (parts: ReadonlyArray<Part>) => Promise<Landed>;
  abort: () => Promise<void>;
}>;

type MultipartUploads<Landed> = Readonly<{
  createMultipartUpload: (key: string, options?: UploadOptions) => Promise<Upload<Landed>>;
  resumeMultipartUpload: (key: string, uploadId: string) => Upload<Landed>;
}>;

export const multipartUploads = <Written, Landed>({
  land,
  write,
}: Readonly<{
  land: (write: () => Promise<Written>, key: string) => Promise<Landed>;
  write: (key: string, value: Uint8Array, options: UploadOptions) => Promise<Written>;
}>): MultipartUploads<Landed> => {
  const started = new Set<string>();
  const open = new Map<string, Readonly<{ options: UploadOptions; parts: Map<number, Payload> }>>();
  const idOf = (key: string, uploadId: string): string => `${uploadId} ${key}`;

  const inProgress = (id: string): Promise<NonNullable<ReturnType<typeof open.get>>> => {
    const upload = open.get(id);

    return upload === undefined
      ? Promise.reject(new Error("The specified multipart upload does not exist"))
      : Promise.resolve(upload);
  };

  const resume = (key: string, uploadId: string): Upload<Landed> => {
    const id = idOf(key, uploadId);

    return {
      key,
      uploadId,
      uploadPart: (partNumber, value) =>
        inProgress(id).then(({ parts }) => {
          parts.set(partNumber, value);

          return { partNumber };
        }),
      complete: (selected) =>
        land(
          () =>
            inProgress(id).then(({ options, parts }) => {
              open.delete(id);

              const bytes = selected.flatMap(({ partNumber }) =>
                Array.from(bytesOf(parts.get(partNumber) ?? ""))
              );

              return write(key, Uint8Array.from(bytes), options);
            }),
          key
        ),
      abort: (): Promise<void> => {
        if (!started.has(id)) return Promise.reject(new Error("Unknown multipart upload"));
        open.delete(id);

        return Promise.resolve();
      },
    };
  };

  return {
    createMultipartUpload: (key, options = {}): Promise<Upload<Landed>> => {
      const uploadId = `upload-${started.size + 1}`;
      started.add(idOf(key, uploadId));
      open.set(idOf(key, uploadId), { options, parts: new Map() });

      return Promise.resolve(resume(key, uploadId));
    },
    resumeMultipartUpload: resume,
  };
};

export const memoryBucket = (): MemoryBucket => {
  const objects = new Map<string, StoredObject>();
  let version = 0;
  let handlePut: (write: Write, key: string) => Promise<Written> = (write) => write();

  const find = (key: string): Option.Option<StoredObject> =>
    Option.fromUndefinedOr(objects.get(key));

  const write = (key: string, value: Payload, options: PutOptions): Promise<Written> => {
    if (!conditionHolds(find(key), options.onlyIf ?? {})) return Promise.resolve(Option.none());
    const bytes = bytesOf(value);
    const digest = digestOf(bytes);

    if (options.sha256 !== undefined && hexOf(options.sha256) !== digest.toHex()) {
      return Promise.reject(new Error("The checksum does not match the object"));
    }

    version += 1;

    const object = {
      key,
      bytes,
      size: bytes.length,
      etag: `v${version}`,
      customMetadata: { ...options.customMetadata },
      checksums: options.sha256 === undefined ? {} : { sha256: digest.buffer },
    };

    objects.set(key, object);

    return Promise.resolve(Option.some(object));
  };

  return {
    objects,
    text: (key) => Option.map(find(key), ({ bytes }) => new TextDecoder().decode(bytes)),
    onPut: (handle): void => {
      handlePut = handle;
    },
    binding: standIn<R2Bucket>({
      ...multipartUploads({
        land: (landing, key) => handlePut(landing, key).then(Option.getOrNull),
        write,
      }),
      put: (key: string, value: Payload, options: PutOptions = {}) =>
        handlePut(() => write(key, value, options), key).then(Option.getOrNull),
      head: (key: string) => Promise.resolve(Option.getOrNull(find(key))),
      get: (key: string) => Promise.resolve(find(key).pipe(Option.map(readable), Option.getOrNull)),
      delete: (key: string) => Promise.resolve(objects.delete(key)),
    }),
  };
};
