import { dayMs, hourMs } from "~/kernel/time.pure";

const reviewEvidenceDays = 30;

const photoReadingHours = 23;

export const maximumRetainedReviewEvidence = 5_000;

export const reviewEvidenceLifetimeMs = reviewEvidenceDays * dayMs;

export const photoReadingLifetimeMs = photoReadingHours * hourMs;
