// Scenario inputs from 116 §15 and the 30-day months in the scale baseline.
// These are per-store constraints, never overrides of service limits.
export function project(directory, mailbox) {
  const permanent = 50_000;
  const dailyIds = 2000;
  const active = permanent + dailyIds * 30;
  const retained = permanent + dailyIds * 360;
  const maxActive = 150_000;
  const maxRetained = 1_000_000;
  const dailyLetters = 20_000 * 5;
  const held = dailyLetters * 30;
  const maxHeld = 4_000_000;
  const raw = held * mailbox.cipherBytes;
  const MiB = 2 ** 20;
  const GiB = 2 ** 30;
  const percent = (count, max) => +(100 * count / max).toFixed(2);
  const daysTo = (target, daily, initial = 0) => Math.ceil((target - initial) / daily);
  return {
    directoryPerCopy: {
      active, maxActive, activePercent: percent(active, maxActive),
      yearDays: 360, retained, maxRetained, retainedPercent: percent(retained, maxRetained),
      dayAt70PercentActive: daysTo(maxActive * 0.7, dailyIds, permanent),
      dayAt70PercentRetained: daysTo(maxRetained * 0.7, dailyIds, permanent),
      dayAtRetainedLimit: daysTo(maxRetained, dailyIds, permanent),
      fileLimitBytes: 8 * GiB, reserveBytes: 64 * MiB, extraWithdrawalIds: 8192,
      textBytes: active * 2048,
      expiredProofBytesIfNoWithdrawals: Math.round(
        (retained - active) * directory.cleanup.proofBytes / directory.cleanup.expiredHeads),
    },
    mailboxPerCopy: {
      dailyLetters, held, maxHeld, heldPercent: percent(held, maxHeld),
      dayAt70PercentHeld: daysTo(maxHeld * 0.7, dailyLetters),
      fileLimitBytes: 32 * GiB, reserveBytes: 128 * MiB, pendingJsonLimitBytes: 24 * GiB,
      allPendingCipherBytes: raw,
      allPendingJsonBytes: held * mailbox.pending.packetBytes / mailbox.pending.pending,
      allTakenProofBytes: held * mailbox.full.proofBytes / mailbox.full.taken,
      perBoxHeld: 1024, perBoxPending: 256, perBoxPendingBytes: 2 * MiB,
      perBoxSustainedDailyTaken: Math.floor(1024 / 30),
    },
    twoCopiesAllPendingCipherBytes: 2 * raw,
  };
}
