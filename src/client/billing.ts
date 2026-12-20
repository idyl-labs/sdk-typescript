// Copyright 2026 Idyl Labs. SPDX-License-Identifier: Apache-2.0

/*
 * An Account's billing: its plan, its usage and settings, its plan changes,
 * its purchases of extra usage and its Stripe portal sessions. Each public
 * view is built field by field from the served record, so a field the
 * product does not offer never reaches a caller.
 */
import type {
  AccountBilling as AccountBillingRecord,
  BillingAction as BillingActionRecord,
  BillingActionKind,
  BillingAllowanceWithheld,
  BillingCardFunding,
  BillingPlan,
  BillingPlanChange as BillingPlanChangeRecord,
  BillingPlanChangeState,
  BillingPortalSession as BillingPortalSessionRecord,
  BillingPurchase as BillingPurchaseRecord,
  BillingPurchaseKind,
  BillingPurchaseState,
  BillingLifecycle,
  BillingRenewalState,
  BillingStanding,
  ComputerSize,
} from "../api/billing.js";
import {
  validateCreateBillingPlanChangeRequest,
  validateCreateBillingPurchaseRequest,
  validateUpdateAccountBillingRequest,
} from "../api/billing.js";
import { TransportError } from "../errors.js";
import { formatCpu, type CpuQuantity } from "../resource/cpu.js";
import { formatMemory, type MemoryQuantity } from "../resource/memory.js";
import { formatVolume, type VolumeQuantity } from "../resource/volume.js";
import {
  durationMilliseconds,
  isZeroDuration,
  type Duration,
} from "../resource/duration.js";
import {
  parseBillingPlanChangeId,
  parseBillingPurchaseId,
} from "../resource/uuid-id.js";
import type { PlacementContext } from "../internal/context.js";
import { isRecord } from "../internal/envelopes.js";
import { billingService, type BillingService } from "../services/billing.js";
import {
  offsetContinue,
  offsetOf,
  pageOf,
  requireLimit,
  signalOf,
  walk,
  type CallOptions,
  type ListOptions,
  type Page,
  type PageOptions,
} from "./common.js";
import { spelled } from "./records.js";

export type {
  BillingActionKind,
  BillingAllowanceWithheld,
  BillingCardFunding,
  BillingPlan,
  BillingPlanChangeState,
  BillingPurchaseKind,
  BillingPurchaseState,
  BillingLifecycle,
  BillingRenewalState,
  BillingStanding,
  ComputerSize,
};
export {
  MICROS_PER_DOLLAR,
  isBillingPlanChangeStateFinal,
  isBillingPurchaseStateFinal,
} from "../api/billing.js";

/**
 * Whether auto-refill is on and how much each refill buys. A refill is an
 * extra usage purchase of kind `auto_refill`, made with the card the
 * Account pays with, at most one each time the balance reaches zero, and
 * never past the spend cap.
 */
export interface BillingAutoRefill {
  /** Whether auto-refill buys extra usage. */
  readonly enabled: boolean;
  /**
   * What one refill buys: a positive whole number of dollars, in
   * micro-dollars. It is kept while auto-refill is off.
   */
  readonly amountMicros: number;
}

/** What an Account's owner sets for its extra usage. */
export interface AccountBillingSpec {
  /**
   * Buys extra usage when the Account's extra usage balance reaches zero.
   * It is off when an Account is created. IDYL turns it off on its own
   * when a refill cannot be charged or a payment is disputed, and says why
   * in {@link AccountBillingStatus.autoRefillStopped}.
   */
  readonly autoRefill: BillingAutoRefill;
  /**
   * The most the Account spends on extra usage in one period, counting
   * purchases paid and pending, whether the owner bought them or
   * auto-refill did; a purchase that would pass it is refused with
   * `ERROR_CODE_SPEND_CAP_REACHED`. `undefined` means no cap, which is how
   * an Account starts. Auto-refill can be on only while a cap is set.
   */
  readonly spendCapMicros?: number;
}

/**
 * What one awake hour of a size costs, before tax, on the standard tier and on
 * each machine tier, and the size this rate prices, so a page can show the size
 * with no second request. IDYL may leave out every field but `size` and
 * `perHourMicros`.
 */
export interface BillingSizeRate {
  /** The size this rate prices. */
  readonly size: ComputerSize;
  /**
   * The price of one hour a Computer is awake at `size` on the standard
   * tier, in micro-dollars. A Computer is billed for the time it is awake:
   * half an hour costs half the rate. Zero is a rate.
   */
  readonly perHourMicros: number;
  /**
   * The price of one hour a Computer is awake at `size` on each machine tier:
   * `economy`, `standard` and `performance` once each, lowest first, the
   * standard tier's equal to `perHourMicros`. A Computer that names a tier
   * is charged that tier's rate. A `best-available` Computer is charged the
   * rate of the tier it runs on, never more than the rate of
   * {@link AccountBillingStatus.highestTier}, so that rate is the most an
   * awake hour of it at `size` costs. `undefined` when IDYL states no tier
   * rates, and then every tier is charged `perHourMicros`.
   */
  readonly tierRates?: readonly BillingTierRate[];
  /** The name to show a person for the size, such as `Small`. */
  readonly label?: string;
  /** The CPU limit of a Computer of the size, such as `2`. */
  readonly cpu?: string;
  /** The memory limit of a Computer of the size, such as `4Gi`. */
  readonly memory?: string;
  /** The most a Computer of the size can store, such as `20Gi`. */
  readonly disk?: string;
  /** `true` when a Computer that states no size, CPU or memory runs at the size. */
  readonly default?: boolean;
}

/** What one awake hour of a size costs on one machine tier, before tax. */
export interface BillingTierRate {
  /**
   * The machine tier: `economy`, `standard` or `performance`. A tier this
   * package does not name is carried unchanged.
   */
  readonly tier: string;
  /**
   * The price of one hour a Computer is awake at the size on `tier`, in
   * micro-dollars. Zero is a rate.
   */
  readonly perHourMicros: number;
}

/**
 * A change of plan that takes effect at the end of the current period: a
 * downgrade, or a cancellation, which is a change to `none`. When it takes
 * effect, the Account's awake Computers larger than `largestSize` are asked
 * to sleep, and each needs a size no larger than it, or an upgrade, before
 * it can wake again. A plan change to the plan in force undoes the pending
 * change.
 */
export interface BillingScheduledChange {
  /** The plan the Account changes to. */
  readonly plan: BillingPlan;
  /** When the change takes effect, the end of the current period, as an RFC 3339 instant. */
  readonly at: string;
  /** The largest size `plan` includes. */
  readonly largestSize: ComputerSize;
}

/** Why and when IDYL turned auto-refill off. */
export interface BillingAutoRefillStop {
  /**
   * `ERROR_CODE_PAYMENT_DECLINED` when a refill could not be charged, or
   * `ERROR_CODE_PAYMENT_DISPUTED` when a payment of the Account was
   * disputed.
   */
  readonly reason: string;
  /** When auto-refill was turned off, as an RFC 3339 instant. */
  readonly at: string;
}

/**
 * One group of the network a plan states: a label for display and the
 * destinations a Computer reaches through the group.
 */
export interface BillingNetworkGroup {
  /** The group's name for display, such as `Package registries`. */
  readonly label: string;
  /**
   * The destinations, each `<protocol>:<port>:<host>`, such as
   * `tcp:443:pypi.org` or `udp:123:ntp.example.com`, in the grammar of a
   * Computer's egress allow entries. A host written `*.name` covers `name`
   * and every name below `name`.
   */
  readonly allow: readonly string[];
}

/**
 * The network a plan states for every Computer of an Account on it, in
 * place of the network each Computer's own settings state. A create or a
 * change of a Computer that states another network is refused with
 * `ERROR_CODE_NETWORK_CLASS_NOT_ADMITTED`.
 */
export interface BillingNetwork {
  /**
   * The network class, `restricted-egress`: a Computer reaches what
   * `groups` name and nothing else, and never a local network. A class this
   * package does not name is carried unchanged.
   */
  readonly class: string;
  /**
   * The destinations a Computer reaches, in groups a person can follow,
   * such as package registries. Besides them a Computer reaches IDYL's own
   * API, which its effective network settings name.
   */
  readonly groups: readonly BillingNetworkGroup[];
}

/**
 * The terms of the free trial an Account starts by giving a card, carried
 * by the `card_trial` offer. A client states the offer from them before the
 * card is given: how long it is free, the plan the card is charged for
 * after the free period, and the cards that can start the trial. The
 * offer of `then` in {@link AccountBillingStatus.plans} gives that plan's
 * name and price.
 */
export interface BillingCardTrialTerms {
  /**
   * How long the trial is free, in whole hours from when the card is
   * accepted, such as 168 for 7 days.
   */
  readonly lengthHours: number;
  /** The plan the card is charged for when the free period ends, such as `pro`. */
  readonly then: BillingPlan;
  /**
   * The funding types a card can have to start the trial, such as `credit`
   * and `debit`. A card of another type fails the plan change with
   * `ERROR_CODE_CARD_TRIAL_CARD_TYPE`, and the same card can still pay for
   * a paid plan. IDYL lists only the types it names, never `unknown`.
   */
  readonly acceptedFunding: readonly BillingCardFunding[];
}

/**
 * The charge that ends the free period of `card_trial`: when the card given
 * at checkout is charged, how much, and for which plan. It is absent while a
 * cancel stands. A plan change to `none` before `chargeAt` stops the charge:
 * nothing is charged, the trial runs to its end, and the read states the
 * cancel as `scheduledChange`. A plan change to `card_trial` takes that
 * cancel back. A plan change to a paid plan charges the card at once
 * instead.
 */
export interface BillingCardTrial {
  /**
   * When the card is charged and the free period ends, as an RFC 3339
   * instant. It equals {@link AccountBillingStatus.periodEnd}.
   */
  readonly chargeAt: string;
  /**
   * What the card is charged at `chargeAt`: `chargePlan`'s price for one
   * month, before tax, which Stripe adds when it charges, in micro-dollars.
   */
  readonly chargeMicros: number;
  /** The plan the Account is on once the charge is paid. */
  readonly chargePlan: BillingPlan;
}

/** Names the smallest plan that includes a size. */
export interface BillingSizePlan {
  /** A size some plan includes. */
  readonly size: ComputerSize;
  /** The smallest plan whose largest size is at least `size`. */
  readonly plan: BillingPlan;
}

/** A plan as it is offered. */
export interface BillingPlanOffer {
  /** The plan's identifier, in the form a plan change uses. */
  readonly plan: BillingPlan;
  /** The plan's name for display, such as `Max 5x`. */
  readonly name: string;
  /**
   * The plan's price for one month, before tax, which Stripe adds when it
   * charges, in micro-dollars. Zero for `trial` and `none`.
   */
  readonly priceMicros: number;
  /** The usage the plan grants each month, in micro-dollars. */
  readonly allowanceMicros: number;
  /** The largest size the plan includes. */
  readonly largestSize: ComputerSize;
  /**
   * The most data an Account on the plan stores across all its Computers,
   * saved history included, such as `400Gi` or `2Ti`. A save or an upload
   * that would go past it fails with `SAVE_REASON_ACCOUNT_STORAGE_LIMIT`.
   * `undefined` when the plan has no such limit.
   */
  readonly storedData?: string;
  /**
   * The most vCPU an Account on the plan keeps awake at once, across all its
   * Computers. Asleep Computers count for nothing. A wake that would go past
   * it fails with `ERROR_CODE_VCPU_LIMIT_REACHED`. `undefined` when the plan
   * has no such limit.
   */
  readonly awakeVCPU?: number;
  /** Whether an Account on the plan can buy extra usage and turn on auto-refill. */
  readonly extraUsage: boolean;
  /**
   * The terms of the free trial an Account starts by giving a card, carried
   * by the `card_trial` offer only. `undefined` on every other offer.
   */
  readonly cardTrial?: BillingCardTrialTerms;
}

/**
 * An Account's billing, as reported by IDYL. Usage is counted the moment it is
 * recorded, before it is settled, so the amounts are the ones the Account's
 * standing is judged on. Instants are RFC 3339 strings.
 */
export interface AccountBillingStatus {
  /** The plan in force. */
  readonly plan: BillingPlan;
  /**
   * The start of the current period, which is `[periodStart, periodEnd)`:
   * one month of the plan in force, or a trial's whole length. An upgrade
   * starts a fresh period at once.
   */
  readonly periodStart: string;
  /** The end of the current period: when the allowance resets, a paid plan renews and a trial ends. */
  readonly periodEnd: string;
  /**
   * The allowance granted for the current period: zero until a paid
   * period's renewal is paid, and zero when it was withheld
   * (`allowanceWithheld`). What is left of it when the period ends expires.
   */
  readonly allowanceMicros: number;
  /**
   * Why the current period's allowance was withheld, when it was;
   * `undefined` otherwise. `trial_one_per_person` is an unpaid allowance
   * withheld because it is given once per person and the verified sign-in
   * email of the Account's owner already holds it on another Account.
   * `trials_closed` is one withheld because IDYL offered no trials when the
   * Account was created. A paid plan's allowance is never withheld for
   * either reason. `trial_limit` is a trial's allowance withheld because no
   * trial was free when the Account's trial was decided: IDYL releases a set
   * number of trials each day, evenly through the day, and
   * {@link Billing.startTrial} starts the trial once one is free.
   * `trial_proof_required` means the owner can connect a GitHub account
   * to request a preview, subject to availability.
   */
  readonly allowanceWithheld?: BillingAllowanceWithheld;
  /**
   * How much of `allowanceMicros` the period's usage has used, never more
   * than `allowanceMicros`. Usage beyond the allowance draws on the extra
   * usage balance.
   */
  readonly usedMicros: number;
  /** The most recent usage reset in this period, omitted if there was none. */
  readonly usageResetAt?: string;
  /**
   * The extra usage bought and unused. It never expires and is used only
   * once the allowance is used up.
   */
  readonly extraBalanceMicros: number;
  /**
   * The extra usage bought in the current period, purchases paid and
   * pending, which is what the spend cap counts.
   */
  readonly extraBoughtMicros: number;
  /**
   * Whether the Account's Computers may wake: `ok`, or `out` when the
   * allowance and the extra usage are used and auto-refill cannot buy
   * more. An `out` Account's wakes and session starts are refused with
   * `ERROR_CODE_OUT_OF_USAGE` and its awake Computers are asked to sleep,
   * their files kept. It is `ok` again after a purchase, an upgrade or the
   * start of its next period; its Computers are not woken by that.
   * `unavailable` is an Account whose wakes, session starts and purchases
   * are refused with `ERROR_CODE_ACCOUNT_UNAVAILABLE`; its awake Computers
   * are asked to sleep, their files kept.
   */
  readonly standing: BillingStanding;
  /**
   * Where the Account stands in its use of the platform: `full`, `trial`
   * while its free trial runs, or `ended` with no paid plan and nothing left
   * to spend. It tells an Account whose free usage has ended from a paying
   * Account that has used up its month, which a `standing` of `out` alone
   * cannot.
   */
  readonly lifecycle: BillingLifecycle;
  /**
   * Whether the plan's latest renewal was paid: `ok`, or `failed` while
   * Stripe retries a payment that failed. The period's allowance is granted
   * only once it is paid; if the retries end unpaid, the plan ends and the
   * Account is on `none`.
   */
  readonly renewal: BillingRenewalState;
  /**
   * The largest size the plan in force includes. A wake or a resize of a
   * Computer to a larger size is refused with `ERROR_CODE_SIZE_NOT_IN_PLAN`.
   */
  readonly largestSize: ComputerSize;
  /**
   * The network every Computer of the Account runs with under the plan in
   * force, when the plan states one. `undefined` when each Computer runs
   * with the network its own settings state.
   */
  readonly network?: BillingNetwork;
  /**
   * The highest machine tier a Computer of the Account may name under the plan
   * in force, such as `standard`; a Computer that names a higher one is
   * refused with `ERROR_CODE_TIER_NOT_IN_PLAN`. A `best-available` Computer
   * is charged the rate of the tier it runs on, never more than this tier's
   * rate in {@link BillingSizeRate.tierRates}. `undefined` when the plan
   * states no tier access, and then a Computer is charged the rate of the
   * tier it runs on.
   */
  readonly highestTier?: string;
  /**
   * Explicit CPU allocation policies the plan in force includes on any
   * eligible tier. Omission grants no choices. A Computer can always use
   * its tier's allocation.
   */
  readonly cpuAllocationPolicies?: readonly string[];
  /**
   * The most data the Account stores across all its Computers under the
   * plan in force, saved history included, such as `400Gi`. `undefined`
   * when the plan has no such limit.
   */
  readonly storedData?: string;
  /**
   * How long, in milliseconds, an Account keeps its files once it has no
   * plan and nothing left to spend, under the default rate card in force.
   * The files are deleted no earlier than that. An Account whose files
   * are already being kept this way keeps the terms it started with.
   * `undefined` when the rate card has no free trial.
   */
  readonly fileRetentionMs?: number;
  /**
   * How long, in milliseconds, before its files are deleted each warning is
   * sent to the Account's owner, longest first. `undefined` when the rate
   * card has no free trial.
   */
  readonly deletionWarningsMs?: readonly number[];
  /**
   * The plan the Account changes to at the end of the current period, when
   * a downgrade or a cancellation is scheduled; `undefined` when none is.
   */
  readonly scheduledChange?: BillingScheduledChange;
  /**
   * The charge that ends the free period while the plan in force is
   * `card_trial` and no cancel stands; `undefined` otherwise.
   */
  readonly cardTrial?: BillingCardTrial;
  /**
   * Why IDYL turned auto-refill off on its own; `undefined` when it did
   * not. It is cleared when auto-refill is turned on again.
   */
  readonly autoRefillStopped?: BillingAutoRefillStop;
  /** Whether Stripe holds invoices for the Account. A portal session shows them. */
  readonly hasInvoices: boolean;
  /**
   * For each size some plan includes, the smallest plan that includes it,
   * smallest size first.
   */
  readonly sizePlans: readonly BillingSizePlan[];
  /**
   * Every plan offered, cheapest first; it always lists the plan in force
   * and the plan of a scheduled change.
   */
  readonly plans: readonly BillingPlanOffer[];
  /**
   * What an awake hour of each size costs the Account's Computers under the
   * rate card in force: one entry per size, smallest first, each with its
   * rate on every machine tier when IDYL states them.
   */
  readonly sizeRates: readonly BillingSizeRate[];
  /**
   * The rate in force for storing one GiB for one month, in micro-dollars,
   * before tax. Zero is a rate.
   */
  readonly storageMicrosPerGiBMonth: number;
  /**
   * The rate in force for downloading one GiB, in micro-dollars, before
   * tax. Zero is a rate.
   */
  readonly downloadMicrosPerGiB: number;
}

/**
 * An Account's billing: `spec` is what the Account's owner sets, and
 * `status` is what IDYL reports. Every Account has one, from sign-up onwards.
 * A plan change, not `spec`, moves the Account to another plan.
 *
 * Every amount of money is in US dollars, as a whole number of
 * micro-dollars (`MICROS_PER_DOLLAR` to the dollar), so amounts sum without
 * rounding. Amounts are never negative.
 */
export interface AccountBilling {
  /** What the Account's owner sets: auto-refill and the spend cap. */
  readonly spec: AccountBillingSpec;
  /** What IDYL reports: the plan, the period, usage, standing and rates. */
  readonly status: AccountBillingStatus;
}

/**
 * A payment the user completes on a page Stripe hosts, for an operation that
 * waits for that payment. Open `url` in the user's browser; Stripe returns the
 * user to IDYL when the payment is done or abandoned. The operation finishes
 * once Stripe confirms the payment, and fails with `ERROR_CODE_ACTION_EXPIRED`
 * if the action expires first.
 */
export interface BillingAction {
  /**
   * `checkout`, a payment in Stripe Checkout where the user enters a card
   * and billing details, or `confirm_payment`, a payment of the saved card
   * that the card's issuer asks the user to authenticate.
   */
  readonly kind: BillingActionKind;
  /**
   * The page, an absolute https URL. It grants the payment it is for to
   * whoever opens it, so show it only to the user who acts.
   */
  readonly url: string;
  /** When the page stops accepting the payment, as an RFC 3339 instant. */
  readonly expiresAt: string;
}

/**
 * A request to change an Account's plan. Creating one answers within a
 * short bounded wait, finished or pending, and the caller reads it until
 * `isBillingPlanChangeStateFinal` says its state is final. What a change
 * does depends on the plan in force and the plan it names:
 *
 * - From `trial` or `none` to a paid plan, the change waits for the user in Stripe
 *   Checkout and is applied once Stripe confirms the first payment.
 * - To `card_trial` from `trial` or `none`, the change waits for the user in
 *   Stripe Checkout, where the card is given and nothing is charged, and is
 *   applied once the checkout completes and the card is accepted. The
 *   status's `plans` lists `card_trial` only while IDYL offers it and the
 *   Account may start one. A person who has had the free trial is refused
 *   at once with `ERROR_CODE_CARD_TRIAL_UNAVAILABLE`, before any checkout. A
 *   card that has had the free trial fails the change with
 *   `ERROR_CODE_CARD_TRIAL_UNAVAILABLE`, and a card of a funding type the
 *   offer does not accept fails it with `ERROR_CODE_CARD_TRIAL_CARD_TYPE`.
 *   Either way the card is not charged and the plan is as it was.
 * - From `card_trial` to a paid plan, the change ends the free period and
 *   charges the card at once, as an upgrade does, and is applied once the
 *   payment is confirmed.
 * - From `card_trial` to `none`, it stops the charge: the change is
 *   scheduled for the trial's end, nothing is charged, and the Account stays
 *   on `card_trial` until then. From `card_trial` to `card_trial`, it takes
 *   that cancel back.
 * - To a plan with a higher price, it is an upgrade: it takes effect at
 *   once, a fresh period starts with the higher plan's whole allowance, what
 *   was left of the old allowance expires, and Stripe charges the saved card
 *   the higher plan's price less a credit for the unused part of the old
 *   period. A
 *   charge the card's issuer asks the user to authenticate waits for the
 *   user; a declined charge fails the change with
 *   `ERROR_CODE_PAYMENT_DECLINED` and leaves the plan as it was. An
 *   upgrade the platform cannot make as priced fails with
 *   `ERROR_CODE_PLAN_CHANGE_UNAVAILABLE`, with nothing charged and the plan
 *   as it was.
 * - To a plan with a lower price, `none` included, it is scheduled for the
 *   end of the current period, in place of any change scheduled before.
 * - To the plan in force, it undoes a scheduled change and is applied at
 *   once; with nothing scheduled it changes nothing.
 *
 * A change made while another is pending supersedes it: the earlier one
 * fails with `ERROR_CODE_PLAN_CHANGE_SUPERSEDED`. A change is kept for a
 * while after it is final, and then reads HTTP 404.
 */
export interface BillingPlanChange {
  /** The change's ID, a canonical UUID, which `getPlanChange` reads. */
  readonly id: string;
  /** The plan the change is to. */
  readonly plan: BillingPlan;
  /** `pending`, `applied`, `scheduled` or `failed`. */
  readonly state: BillingPlanChangeState;
  /**
   * Why a failed change was not made: `ERROR_CODE_PAYMENT_DECLINED`,
   * `ERROR_CODE_ACTION_EXPIRED`, `ERROR_CODE_PLAN_CHANGE_SUPERSEDED`,
   * `ERROR_CODE_PLAN_CHANGE_UNAVAILABLE`,
   * `ERROR_CODE_CARD_TRIAL_UNAVAILABLE` or
   * `ERROR_CODE_CARD_TRIAL_CARD_TYPE`. Only a failed change carries one.
   */
  readonly reason?: string;
  /** The payment the user completes in Stripe, carried by a pending change that waits for one. */
  readonly action?: BillingAction;
  /**
   * When an applied change took effect, or when a scheduled change takes
   * effect; `undefined` while pending and once failed.
   */
  readonly effectiveAt?: string;
}

/**
 * A purchase of extra usage. Creating one answers within a short bounded
 * wait, finished or pending, and the caller reads it until
 * `isBillingPurchaseStateFinal` says its state is final. A purchase on an
 * Account with no saved card waits for the user in Stripe Checkout; one the
 * card's issuer asks the user to authenticate goes there too. An
 * auto-refill purchase is charged with no user present, so a charge that
 * needs the user fails it with `ERROR_CODE_PAYMENT_DECLINED` and turns
 * auto-refill off.
 */
export interface BillingPurchase {
  /** The purchase's ID, a canonical UUID, which `purchases.get` reads. */
  readonly id: string;
  /** `manual`, a purchase a user created, or `auto_refill`. */
  readonly kind: BillingPurchaseKind;
  /** The extra usage bought, before tax, in micro-dollars. */
  readonly amountMicros: number;
  /**
   * `pending`, which counts against the spend cap; `paid`, whose amount is
   * in the extra usage balance; or `failed`, which charged nothing and does
   * not count against the cap.
   */
  readonly state: BillingPurchaseState;
  /**
   * Why a failed purchase was not paid: `ERROR_CODE_PAYMENT_DECLINED` or
   * `ERROR_CODE_ACTION_EXPIRED`. Only a failed purchase carries one.
   */
  readonly reason?: string;
  /** The payment the user completes in Stripe, carried by a pending purchase that waits for one. */
  readonly action?: BillingAction;
  /** When the purchase was recorded, as an RFC 3339 instant. */
  readonly createdAt: string;
}

/**
 * A session of Stripe's customer portal, where the user manages the
 * Account's card, billing address and tax IDs and reads its invoices and
 * receipts. It is short-lived: open `url` in the user's browser at once and
 * create another for a later visit. The portal does not change plans.
 */
export interface BillingPortalSession {
  /**
   * The session's page, an absolute https URL. It signs whoever opens it in to
   * the Account's billing details, so show it only to the user who asked.
   */
  readonly url: string;
}

/**
 * Changes an Account's billing settings field by field: a field left out
 * keeps its value. The merged settings are judged as a whole: auto-refill
 * on with no cap is refused with `ERROR_CODE_AUTO_REFILL_NEEDS_SPEND_CAP`,
 * and auto-refill on for a plan without extra usage with
 * `ERROR_CODE_EXTRA_USAGE_NOT_IN_PLAN`. A refused update changes nothing.
 * Lowering the cap below what the period has bought already is allowed: it
 * refuses further purchases in the period.
 */
export interface UpdateBillingOptions extends CallOptions {
  /** Replaces the auto-refill setting whole. */
  readonly autoRefill?: BillingAutoRefill;
  /**
   * Replaces the spend cap, which must not be negative, in micro-dollars;
   * `null` removes the cap.
   */
  readonly spendCapMicros?: number | null;
}

/** Asks for the Account's plan to change. */
export interface CreatePlanChangeOptions extends CallOptions {
  /**
   * The plan to change to: one {@link AccountBillingStatus.plans} lists, or
   * the plan in force to undo a scheduled change.
   */
  readonly plan: BillingPlan;
  /**
   * Makes an equal retry within its window return the same change rather
   * than make a second one. At most 64 bytes.
   */
  readonly idempotencyKey?: string;
}

/**
 * Buys extra usage with the card the Account pays with. Only an Account on
 * a plan with extra usage can buy it (`ERROR_CODE_EXTRA_USAGE_NOT_IN_PLAN`),
 * and never past its spend cap (`ERROR_CODE_SPEND_CAP_REACHED`). A refused
 * purchase records nothing.
 */
export interface CreatePurchaseOptions extends CallOptions {
  /**
   * The extra usage to buy: a positive whole number of dollars, in
   * micro-dollars, before tax, which Stripe adds.
   */
  readonly amountMicros: number;
  /**
   * Makes an equal retry within its window return the same purchase rather
   * than charge twice. At most 64 bytes.
   */
  readonly idempotencyKey?: string;
}

/** The Account's purchases of extra usage, newest first, auto-refill purchases included. */
export interface BillingPurchases {
  /**
   * Buys extra usage. The answer is the purchase as it stood when IDYL's
   * short wait ended: paid or failed, or pending, in which case its
   * `action` may name a page the user completes in Stripe.
   *
   * @throws {@link TypeError} `amountMicros` is not a positive whole number
   *   of dollars in micro-dollars, or `idempotencyKey` is not a string of at
   *   most 64 bytes, before any request is sent
   * @throws {@link ApiError} IDYL refuses the purchase, such as with
   *   `ERROR_CODE_EXTRA_USAGE_NOT_IN_PLAN` or `ERROR_CODE_SPEND_CAP_REACHED`;
   *   a refused purchase records nothing
   * @throws {@link TransportError} the request does not complete, or its
   *   answer cannot be read
   */
  create(options: CreatePurchaseOptions): Promise<BillingPurchase>;
  /**
   * Reads one purchase.
   *
   * @param purchaseId - The purchase's `id`.
   * @throws {@link TypeError} `purchaseId` is not a canonical UUID, before
   *   any request is sent
   * @throws {@link ApiError} IDYL refuses the read, such as with status 404
   *   for a purchase the Account does not hold
   * @throws {@link TransportError} the request does not complete, or its
   *   answer cannot be read
   */
  get(purchaseId: string, options?: CallOptions): Promise<BillingPurchase>;
  /**
   * Every purchase, page by page.
   *
   * @throws {@link TypeError} `limit` is not a positive integer
   * @throws {@link ApiError} IDYL refuses the request
   * @throws {@link TransportError} the request does not complete, or its
   *   answer cannot be read
   */
  list(options?: ListOptions): AsyncIterable<BillingPurchase>;
  /**
   * One page of the purchases.
   *
   * @throws {@link TypeError} `limit` is not a positive integer, or
   *   `continue` is not one a page of this listing returned, before any
   *   request is sent
   * @throws {@link ApiError} IDYL refuses the request
   * @throws {@link TransportError} the request does not complete, or its
   *   answer cannot be read
   */
  listPage(options?: PageOptions): Promise<Page<BillingPurchase>>;
}

/**
 * The billing of the Account the client's credential acts as. Read it when
 * a program starts and in the background: no wake, session or command
 * needs a billing read first, since each answers a billing refusal itself
 * (`isOutOfUsage`, `sizeNotInPlan`). Every request is judged before it is
 * sent: an invalid option or a malformed ID throws a `TypeError` and sends
 * nothing.
 *
 * @example
 * ```ts
 * import { MICROS_PER_DOLLAR } from "@idyl-sh/sdk";
 *
 * const { status } = await idyl.billing.get();
 * const left = (status.allowanceMicros - status.usedMicros) / MICROS_PER_DOLLAR;
 * console.log(`${status.plan}: $${left.toFixed(2)} of allowance left`);
 * console.log(`resets ${status.periodEnd}, standing ${status.standing}`);
 * ```
 */
export interface Billing {
  /**
   * The Account's billing.
   *
   * @throws {@link ApiError} IDYL refuses the request
   * @throws {@link TransportError} the request does not complete, or its
   *   answer cannot be read
   */
  get(options?: CallOptions): Promise<AccountBilling>;
  /**
   * Changes the Account's billing settings and returns the billing that
   * results.
   *
   * @throws {@link TypeError} the update states no field, or a field is
   *   invalid, before any request is sent
   * @throws {@link ApiError} IDYL refuses the settings, such as with
   *   `ERROR_CODE_AUTO_REFILL_NEEDS_SPEND_CAP` or
   *   `ERROR_CODE_EXTRA_USAGE_NOT_IN_PLAN`; a refused update changes
   *   nothing
   * @throws {@link TransportError} the request does not complete, or its
   *   answer cannot be read
   */
  update(options: UpdateBillingOptions): Promise<AccountBilling>;
  /**
   * Asks for the Account's plan to change. The answer is the change as it
   * stood when IDYL's short wait ended: applied, scheduled or failed, or
   * pending, in which case its `action` may name a page the user completes
   * in Stripe.
   *
   * @throws {@link TypeError} `plan` is not in the form of a plan, or
   *   `idempotencyKey` is not a string of at most 64 bytes, before any
   *   request is sent
   * @throws {@link ApiError} IDYL refuses the change, such as with
   *   `ERROR_CODE_PLAN_NOT_OFFERED`, or with
   *   `ERROR_CODE_CARD_TRIAL_UNAVAILABLE` for a change to `card_trial` by a
   *   person who has had the free trial
   * @throws {@link TransportError} the request does not complete, or its
   *   answer cannot be read
   */
  createPlanChange(
    options: CreatePlanChangeOptions,
  ): Promise<BillingPlanChange>;
  /**
   * Reads one plan change of the Account.
   *
   * @param planChangeId - The plan change's `id`.
   * @throws {@link TypeError} `planChangeId` is not a canonical UUID, before
   *   any request is sent
   * @throws {@link ApiError} IDYL refuses the read, such as with status 404
   *   for a change it does not keep
   * @throws {@link TransportError} the request does not complete, or its
   *   answer cannot be read
   */
  getPlanChange(
    planChangeId: string,
    options?: CallOptions,
  ): Promise<BillingPlanChange>;
  /**
   * Opens a session of Stripe's customer portal for the Account.
   *
   * @throws {@link ApiError} IDYL refuses the request
   * @throws {@link TransportError} the request does not complete, or its
   *   answer cannot be read
   */
  createPortalSession(options?: CallOptions): Promise<BillingPortalSession>;
  /**
   * Starts the Account's trial when its allowance was withheld with
   * `trial_limit` and a trial is free, and returns the billing that results.
   * In every other state it changes nothing and returns the billing, so
   * asking again is safe.
   *
   * @throws {@link ApiError} IDYL refuses the request: with
   *   `ERROR_CODE_TRIAL_LIMIT_REACHED` when no trial is free, and then
   *   `retryAfterMs` is the wait until the next one whenever the runtime
   *   exposes `Retry-After`; or with `ERROR_CODE_ACCOUNT_UNAVAILABLE`. A
   *   refused request changes nothing
   * @throws {@link TransportError} the request does not complete, or its
   *   answer cannot be read
   */
  startTrial(options?: CallOptions): Promise<AccountBilling>;
  /** The Account's purchases of extra usage. */
  readonly purchases: BillingPurchases;
}

/** Builds the billing of the Account the client's credential acts as. */
export function billing(
  context: (options?: CallOptions) => Promise<PlacementContext>,
): Billing {
  const service = async (
    options: CallOptions | undefined,
  ): Promise<{
    readonly context: PlacementContext;
    readonly service: BillingService;
  }> => {
    const resolved = await context(options);
    return {
      context: resolved,
      service: billingService(resolved.state, resolved.scope.accountId),
    };
  };
  const listPage = async (
    options: PageOptions = {},
  ): Promise<Page<BillingPurchase>> => {
    const limit = requireLimit(options.limit);
    const offset = offsetOf(options.continue) ?? 0;
    const page = await (
      await service(options)
    ).service.purchases.list(
      {
        ...(limit === undefined ? {} : { limit }),
        ...(offset === 0 ? {} : { offset }),
      },
      signalOf(options),
    );
    return pageOf(
      page.items.map(purchaseOf),
      offsetContinue(offset, page.items.length, page.totalCount),
    );
  };
  return Object.freeze({
    async get(options: CallOptions = {}) {
      const resolved = await service(options);
      const { billing: record } = await resolved.service.get(signalOf(options));
      return await billingOf(record, resolved.context, options);
    },
    async update(options: UpdateBillingOptions) {
      const request = updateRequest(options);
      validateUpdateAccountBillingRequest(request);
      const resolved = await service(options);
      const { billing: record } = await resolved.service.update(
        request,
        signalOf(options),
      );
      return await billingOf(record, resolved.context, options);
    },
    async createPlanChange(options: CreatePlanChangeOptions) {
      if (typeof (options.plan as unknown) !== "string") {
        throw new TypeError("plan must be a string");
      }
      const request = {
        plan: options.plan,
        ...keyOption(options.idempotencyKey),
      };
      validateCreateBillingPlanChangeRequest(request);
      const { planChange } = await (
        await service(options)
      ).service.createPlanChange(request, signalOf(options));
      return planChangeOf(planChange);
    },
    async getPlanChange(planChangeId: string, options: CallOptions = {}) {
      const id = parseBillingPlanChangeId(planChangeId);
      const { planChange } = await (
        await service(options)
      ).service.getPlanChange(id, signalOf(options));
      return planChangeOf(planChange);
    },
    async createPortalSession(options: CallOptions = {}) {
      const { portalSession } = await (
        await service(options)
      ).service.createPortalSession(signalOf(options));
      return portalSessionOf(portalSession);
    },
    async startTrial(options: CallOptions = {}) {
      const resolved = await service(options);
      const { billing: record } = await resolved.service.startTrial(
        signalOf(options),
      );
      return await billingOf(record, resolved.context, options);
    },
    purchases: Object.freeze({
      async create(options: CreatePurchaseOptions) {
        const request = {
          amountMicros: requireMicros(options.amountMicros, "amountMicros"),
          ...keyOption(options.idempotencyKey),
        };
        validateCreateBillingPurchaseRequest(request);
        const { purchase } = await (
          await service(options)
        ).service.purchases.create(request, signalOf(options));
        return purchaseOf(purchase);
      },
      async get(purchaseId: string, options: CallOptions = {}) {
        const id = parseBillingPurchaseId(purchaseId);
        const { purchase } = await (
          await service(options)
        ).service.purchases.get(id, signalOf(options));
        return purchaseOf(purchase);
      },
      list: (options: ListOptions = {}) => walk(listPage, options),
      listPage,
    }),
  });
}

/**
 * The settings update an option set states, its numbers judged as whole
 * numbers of micro-dollars before the update's own validation judges it.
 */
function updateRequest(options: UpdateBillingOptions): {
  readonly autoRefill?: {
    readonly enabled: boolean;
    readonly amountMicros: number;
  };
  readonly spendCapMicros?: number | null;
} {
  const { autoRefill, spendCapMicros } = options;
  if (
    autoRefill !== undefined &&
    (typeof (autoRefill as unknown) !== "object" ||
      (autoRefill as unknown) === null ||
      typeof (autoRefill.enabled as unknown) !== "boolean")
  ) {
    throw new TypeError(
      "autoRefill must be an object with a boolean enabled and an amountMicros",
    );
  }
  return {
    ...(autoRefill === undefined
      ? {}
      : {
          autoRefill: {
            enabled: autoRefill.enabled,
            amountMicros: requireMicros(
              autoRefill.amountMicros,
              "autoRefill.amountMicros",
            ),
          },
        }),
    ...(spendCapMicros === undefined
      ? {}
      : {
          spendCapMicros:
            spendCapMicros === null
              ? null
              : requireMicros(spendCapMicros, "spendCapMicros"),
        }),
  };
}

/** Judges an amount a caller states: a safe integer of micro-dollars. */
function requireMicros(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new TypeError(`${field} must be a whole number of micro-dollars`);
  }
  return value;
}

/** The idempotency key a caller states, as the request's own field. */
function keyOption(key: unknown): { readonly idempotencyKey?: string } {
  if (key === undefined) return {};
  if (typeof key !== "string") {
    throw new TypeError("idempotencyKey must be a string");
  }
  return { idempotencyKey: key };
}

/**
 * The public view of a served billing. The rates are the ones the
 * Account's Computers are charged: those of the place they live in when
 * its rate card differs from the default, read through the client's
 * placement only then, and the default rates otherwise.
 */
async function billingOf(
  record: AccountBillingRecord,
  context: PlacementContext,
  options: CallOptions,
): Promise<AccountBilling> {
  const spec = objectOf(record.spec);
  const status = objectOf(record.status);
  const autoRefill = objectOf(spec["autoRefill"]);
  const cap = spec["spendCapMicros"];
  const scheduled = status["scheduledChange"];
  const cardTrial = status["cardTrial"];
  const stopped = status["autoRefillStopped"];
  const withheld = status["allowanceWithheld"];
  return Object.freeze({
    spec: Object.freeze({
      autoRefill: Object.freeze({
        enabled: autoRefill["enabled"] === true,
        amountMicros: micros(autoRefill["amountMicros"]),
      }),
      ...(cap === undefined || cap === null
        ? {}
        : { spendCapMicros: micros(cap) }),
    }),
    status: Object.freeze({
      plan: text(status["plan"]),
      periodStart: text(status["periodStart"]),
      periodEnd: text(status["periodEnd"]),
      allowanceMicros: micros(status["allowanceMicros"]),
      ...(typeof withheld === "string" && withheld !== ""
        ? { allowanceWithheld: withheld }
        : {}),
      usedMicros: micros(status["usedMicros"]),
      ...optionalText(status, "usageResetAt"),
      extraBalanceMicros: micros(status["extraBalanceMicros"]),
      extraBoughtMicros: micros(status["extraBoughtMicros"]),
      standing: text(status["standing"]),
      lifecycle: text(status["lifecycle"]),
      renewal: text(status["renewal"]),
      largestSize: text(status["largestSize"]),
      ...networkOf(status["network"]),
      ...optionalText(status, "highestTier"),
      ...cpuPolicies(status["cpuAllocationPolicies"]),
      ...quantityText(
        "storedData",
        status["storedData"] as VolumeQuantity | undefined,
        formatVolume,
      ),
      ...fileTerms(status),
      ...(isRecord(scheduled)
        ? {
            scheduledChange: Object.freeze({
              plan: text(scheduled["plan"]),
              at: text(scheduled["at"]),
              largestSize: text(scheduled["largestSize"]),
            }),
          }
        : {}),
      ...(isRecord(cardTrial)
        ? {
            cardTrial: Object.freeze({
              chargeAt: text(cardTrial["chargeAt"]),
              chargeMicros: micros(cardTrial["chargeMicros"]),
              chargePlan: text(cardTrial["chargePlan"]),
            } satisfies BillingCardTrial),
          }
        : {}),
      ...(isRecord(stopped)
        ? {
            autoRefillStopped: Object.freeze({
              reason: text(stopped["reason"]),
              at: text(stopped["at"]),
            }),
          }
        : {}),
      hasInvoices: status["hasInvoices"] === true,
      sizePlans: listOf(status["sizePlans"], (item) =>
        Object.freeze({ size: text(item["size"]), plan: text(item["plan"]) }),
      ),
      plans: listOf(status["plans"], (item) =>
        Object.freeze({
          plan: text(item["plan"]),
          name: text(item["name"]),
          priceMicros: micros(item["priceMicros"]),
          allowanceMicros: micros(item["allowanceMicros"]),
          largestSize: text(item["largestSize"]),
          ...quantityText(
            "storedData",
            item["storedData"] as VolumeQuantity | undefined,
            formatVolume,
          ),
          ...count("awakeVCPU", item["awakeVCPU"]),
          extraUsage: item["extraUsage"] === true,
          ...cardTrialTermsOf(item["cardTrial"]),
        }),
      ),
      sizeRates: await chargedRates(record, context, options),
      storageMicrosPerGiBMonth: micros(status["storageMicrosPerGiBMonth"]),
      downloadMicrosPerGiB: micros(status["downloadMicrosPerGiB"]),
    }),
  });
}

/**
 * The rates the Account's Computers are charged, each size with its tier
 * rates. The billing read names the default rates and, apart, the rates of
 * every place the Account may use whose rate card differs; only when it
 * names any is the client's one place resolved to choose among them.
 */
async function chargedRates(
  record: AccountBillingRecord,
  context: PlacementContext,
  options: CallOptions,
): Promise<readonly BillingSizeRate[]> {
  const status = objectOf(record.status);
  const overrides = status["subnetSizeRates"];
  let rates: unknown = status["sizeRates"];
  if (Array.isArray(overrides) && overrides.length > 0) {
    const { subnet } = await context.placement.resolve(
      context.scope.accountId,
      signalOf(options),
    );
    const own = (overrides as readonly unknown[]).find(
      (entry) => isRecord(entry) && entry["subnet"] === subnet,
    );
    if (isRecord(own)) rates = own["sizeRates"];
  }
  return listOf(rates, (item: Record<string, unknown>) =>
    Object.freeze({
      size: text(item["size"]),
      perHourMicros: micros(item["perHourMicros"]),
      ...tierRatesOf(item["tierRates"]),
      ...optionalText(item, "label"),
      ...quantityText("cpu", item["cpu"] as CpuQuantity | undefined, formatCpu),
      ...quantityText(
        "memory",
        item["memory"] as MemoryQuantity | undefined,
        formatMemory,
      ),
      ...quantityText(
        "disk",
        item["disk"] as VolumeQuantity | undefined,
        formatVolume,
      ),
      ...(item["default"] === true ? { default: true } : {}),
    } satisfies BillingSizeRate),
  );
}

/**
 * The served network the plan states, present only when the status carries
 * one as an object. A rule that is not a string is left out.
 */
function networkOf(value: unknown): { readonly network?: BillingNetwork } {
  if (!isRecord(value)) return {};
  return {
    network: Object.freeze({
      class: text(value["class"]),
      groups: listOf(value["groups"], (group) =>
        Object.freeze({
          label: text(group["label"]),
          allow: Object.freeze(
            Array.isArray(group["allow"])
              ? (group["allow"] as readonly unknown[]).filter(
                  (rule): rule is string => typeof rule === "string",
                )
              : [],
          ),
        } satisfies BillingNetworkGroup),
      ),
    } satisfies BillingNetwork),
  };
}

/**
 * The served terms of the card trial's offer, present only when the offer
 * carries them as an object. A funding type that is not a string is left
 * out.
 */
function cardTrialTermsOf(value: unknown): {
  readonly cardTrial?: BillingCardTrialTerms;
} {
  if (!isRecord(value)) return {};
  const funding = value["acceptedFunding"];
  return {
    cardTrial: Object.freeze({
      lengthHours: hours(value["lengthHours"]),
      then: text(value["then"]),
      acceptedFunding: Object.freeze(
        Array.isArray(funding)
          ? (funding as readonly unknown[]).filter(
              (type): type is string => typeof type === "string",
            )
          : [],
      ),
    } satisfies BillingCardTrialTerms),
  };
}

/** A served size's tier rates, present only when it states any. */
function tierRatesOf(value: unknown): {
  readonly tierRates?: readonly BillingTierRate[];
} {
  const tierRates = listOf(value, (item) =>
    Object.freeze({
      tier: text(item["tier"]),
      perHourMicros: micros(item["perHourMicros"]),
    } satisfies BillingTierRate),
  );
  return tierRates.length === 0 ? {} : { tierRates };
}

/** The public view of a served plan change. */
function planChangeOf(record: BillingPlanChangeRecord): BillingPlanChange {
  const change = objectOf(record);
  return Object.freeze({
    id: text(change["id"]),
    plan: text(change["plan"]),
    state: text(change["state"]),
    ...optionalText(change, "reason"),
    ...actionOption(change["action"]),
    ...optionalText(change, "effectiveAt"),
  });
}

/** The public view of a served purchase. */
function purchaseOf(record: BillingPurchaseRecord): BillingPurchase {
  const purchase = objectOf(record);
  return Object.freeze({
    id: text(purchase["id"]),
    kind: text(purchase["kind"]),
    amountMicros: micros(purchase["amountMicros"]),
    state: text(purchase["state"]),
    ...optionalText(purchase, "reason"),
    ...actionOption(purchase["action"]),
    createdAt: text(purchase["createdAt"]),
  });
}

/** The public view of a served portal session. */
function portalSessionOf(
  record: BillingPortalSessionRecord,
): BillingPortalSession {
  return Object.freeze({ url: text(objectOf(record)["url"]) });
}

/** A served payment page, when one is carried. */
function actionOption(value: unknown): { readonly action?: BillingAction } {
  if (!isRecord(value)) return {};
  const action = value as Partial<Record<keyof BillingActionRecord, unknown>>;
  return {
    action: Object.freeze({
      kind: text(action.kind),
      url: text(action.url),
      expiresAt: text(action.expiresAt),
    }),
  };
}

/**
 * A served field that must be an object, such as a billing's `spec`; a
 * response without one cannot be read.
 */
function objectOf(value: unknown): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new TransportError(
      "invalid_response",
      "billing response carries no object where one is required",
    );
  }
  return value;
}

function cpuPolicies(
  value: unknown,
): Pick<AccountBillingStatus, "cpuAllocationPolicies"> {
  if (!Array.isArray(value)) return {};
  const policies = value.filter(
    (policy): policy is string =>
      typeof policy === "string" && policy.length > 0,
  );
  return policies.length === 0
    ? {}
    : { cpuAllocationPolicies: Object.freeze(policies) };
}

/** A served list of objects, each through `view`; anything else reads as empty. */
function listOf<T>(
  value: unknown,
  view: (item: Record<string, unknown>) => T,
): readonly T[] {
  if (!Array.isArray(value)) return Object.freeze([]);
  return Object.freeze(
    value
      .filter((item): item is Record<string, unknown> => isRecord(item))
      .map(view),
  );
}

/** A served string, or the empty string when it is absent or not a string. */
function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

/** A served optional quantity in its spelling, present only when it has one. */
function quantityText<K extends string, T>(
  key: K,
  value: T | undefined,
  format: (value: T) => string,
): Readonly<Partial<Record<K, string>>> {
  const spelling = spelled(value, format);
  return (spelling === undefined ? {} : { [key]: spelling }) as Readonly<
    Partial<Record<K, string>>
  >;
}

/** A served optional count, present only when it is a positive safe integer. */
function count<K extends string>(
  key: K,
  value: unknown,
): Readonly<Partial<Record<K, number>>> {
  return (
    typeof value === "number" && Number.isSafeInteger(value) && value > 0
      ? { [key]: value }
      : {}
  ) as Readonly<Partial<Record<K, number>>>;
}

/**
 * The served terms on which the Account's files are kept, in milliseconds,
 * present only when the status states a retention.
 */
function fileTerms(status: Record<string, unknown>): {
  readonly fileRetentionMs?: number;
  readonly deletionWarningsMs?: readonly number[];
} {
  const retention = status["fileRetention"] as Duration | undefined;
  if (retention === undefined || isZeroDuration(retention)) return {};
  const warnings = (status["deletionWarnings"] ?? []) as readonly Duration[];
  return {
    fileRetentionMs: durationMilliseconds(retention),
    deletionWarningsMs: Object.freeze(warnings.map(durationMilliseconds)),
  };
}

/** A served optional string, present only when it is a non-empty string. */
function optionalText<K extends string>(
  record: Record<string, unknown>,
  key: K,
): Readonly<Partial<Record<K, string>>> {
  const value = record[key];
  return (
    typeof value === "string" && value !== "" ? { [key]: value } : {}
  ) as Readonly<Partial<Record<K, string>>>;
}

/**
 * A served whole number of hours. A length that is not a whole number
 * within `Number.MAX_SAFE_INTEGER` cannot be shown as the length it is, so
 * the response is refused rather than read as another length.
 */
function hours(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (value === undefined) return 0;
  throw new TransportError(
    "invalid_response",
    "billing response carries a length that is not a safe whole number",
  );
}

/**
 * A served amount of micro-dollars. An amount that is not a whole number
 * within `Number.MAX_SAFE_INTEGER` cannot be shown as the number it is, so
 * the response is refused rather than read as another amount.
 */
function micros(value: unknown): number {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (value === undefined) return 0;
  throw new TransportError(
    "invalid_response",
    "billing response carries an amount that is not a safe whole number",
  );
}
