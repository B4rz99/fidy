import { Layer } from "effect";
import type { HttpClient } from "effect/http";
import type { Biometrics, OfferAnswer } from "@/features/app-lock/contract";
import { AccountModel } from "@/features/account/model";
import { AppLockModel } from "@/features/app-lock/model";
import { AssistantModel } from "@/features/assistant/model";
import type { Clipboard, ExternalPage } from "@/features/authentication/contract";
import { AuthenticationModel } from "@/features/authentication/model";
import { BudgetsModel } from "@/features/budgets/model";
import { DashboardModel } from "@/features/dashboard/model";
import { NeedsReviewModel } from "@/features/needs-review/model";
import { NoticesModel } from "@/features/notices/model";
import { QuickRecordModel } from "@/features/quick-record/model";
import { CorrectionModel, TransactionsModel } from "@/features/transactions/model";
import { RecurringModel } from "@/features/recurring/model";
import { UploadModel } from "@/features/upload/model";
import type { Navigator } from "@/navigation/navigator";
import { BearerCustody } from "@/session/custody";
import { type ApiOrigin, WebSessionOwner } from "@/session/owner";
import type { SecureStorage } from "@/session/secure-storage";
import { BearerTransport } from "@/transport/http";

export type AppCore =
  | AccountModel
  | AuthenticationModel
  | DashboardModel
  | QuickRecordModel
  | TransactionsModel
  | CorrectionModel
  | NeedsReviewModel
  | UploadModel
  | BudgetsModel
  | RecurringModel
  | AssistantModel
  | NoticesModel
  | AppLockModel
  | WebSessionOwner
  | BearerTransport;

export const appCore: Layer.Layer<
  AppCore,
  never,
  | SecureStorage
  | Navigator
  | HttpClient.HttpClient
  | ApiOrigin
  | ExternalPage
  | Clipboard
  | Biometrics
  | OfferAnswer
> = AppLockModel.layer.pipe(
  Layer.provideMerge(AccountModel.layer),
  Layer.provideMerge(AuthenticationModel.layer),
  Layer.provideMerge(AssistantModel.layer),
  Layer.provideMerge(NoticesModel.layer),
  Layer.provideMerge(RecurringModel.layer),
  Layer.provideMerge(BudgetsModel.layer),
  Layer.provideMerge(UploadModel.layer),
  Layer.provideMerge(NeedsReviewModel.layer),
  Layer.provideMerge(CorrectionModel.layer),
  Layer.provideMerge(QuickRecordModel.layer),
  Layer.provideMerge(TransactionsModel.layer),
  Layer.provideMerge(DashboardModel.layer),
  Layer.provideMerge(WebSessionOwner.layer),
  Layer.provideMerge(BearerTransport.layer),
  Layer.provide(BearerCustody.supplyingTransport)
);
