'use client';

import { FormEvent, useMemo, useState } from 'react';
import styles from './page.module.css';
import {
  initialMerchants,
  initialProcessors,
  seededTransactions,
} from '../lib/mockData';
import {
  Merchant,
  PaymentProcessor,
  RoutedTransaction,
  RoutingScore,
  TransactionRequest,
} from '../lib/types';
import {
  buildRoutingDecision,
  calculateRoutingScores,
  updateThroughputSnapshot,
} from '../lib/routing';

const currencyFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 0,
});

const feeFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 2,
});

const percentageFormatter = new Intl.NumberFormat('en-US', {
  style: 'percent',
  minimumFractionDigits: 1,
  maximumFractionDigits: 1,
});

const randomId = () => `TX-${Math.floor(Math.random() * 90000 + 10000)}`;

const CHANNEL_LABEL: Record<string, string> = {
  card: 'Card',
  bank_transfer: 'Bank Transfer',
  wallet: 'Digital Wallet',
  crypto: 'Crypto',
};

type DecisionContext = {
  request: TransactionRequest;
  merchant: Merchant;
  scores: RoutingScore[];
  decision: ReturnType<typeof buildRoutingDecision>;
  primaryProcessor: PaymentProcessor;
  finalProcessor: PaymentProcessor;
  fallbackUsed: boolean;
};

export default function Home() {
  const [processors, setProcessors] = useState(initialProcessors);
  const [merchants] = useState(initialMerchants);
  const [transactions, setTransactions] = useState(seededTransactions);
  const [decisionContext, setDecisionContext] = useState<DecisionContext | null>(
    null,
  );

  const firstMerchant = merchants[0];

  const [draft, setDraft] = useState<TransactionRequest>({
    merchantId: firstMerchant.id,
    amount: Math.round(firstMerchant.averageTicket * 2.5),
    currency: firstMerchant.supportedCurrencies[0],
    channel: 'card',
    region: firstMerchant.operatingRegions[0],
    riskScore: 0.32,
  });

  const merchant = useMemo(
    () => merchants.find((entry) => entry.id === draft.merchantId) ?? merchants[0],
    [draft.merchantId, merchants],
  );

  const merchantCurrencies = merchant.supportedCurrencies;
  const merchantRegions = merchant.operatingRegions;

  const totalVolume = useMemo(
    () => transactions.reduce((acc, entry) => acc + entry.amount, 0),
    [transactions],
  );

  const rerouteRate = useMemo(
    () =>
      transactions.length === 0
        ? 0
        : transactions.filter((entry) => entry.status === 'rerouted').length /
          transactions.length,
    [transactions],
  );

  const declineRate = useMemo(
    () =>
      transactions.length === 0
        ? 0
        : transactions.filter((entry) => entry.status === 'failed').length /
          transactions.length,
    [transactions],
  );

  const averageFee = useMemo(() => {
    if (transactions.length === 0) return 0;
    const totalFees = transactions.reduce(
      (acc, transaction) => acc + transaction.feeApplied,
      0,
    );
    return totalFees / transactions.length;
  }, [transactions]);

  const activeProcessors = processors.filter(
    (processor) => processor.status !== 'offline',
  );

  const handleDraftChange = (name: string, value: string) => {
    setDraft((prev) => {
      if (name === 'merchantId') {
        const updatedMerchant = merchants.find(
          (entry) => entry.id === value,
        ) as Merchant | undefined;
        if (!updatedMerchant) {
          return prev;
        }
        return {
          merchantId: updatedMerchant.id,
          amount: Math.round(updatedMerchant.averageTicket * 2.25),
          currency: updatedMerchant.supportedCurrencies[0],
          channel: prev.channel,
          region: updatedMerchant.operatingRegions[0],
          riskScore: Math.min(0.9, Math.max(0.05, updatedMerchant.chargebackRate)),
        };
      }

      if (name === 'amount') {
        const sanitized = Number(value) || 0;
        return { ...prev, amount: sanitized };
      }

      if (name === 'riskScore') {
        return { ...prev, riskScore: Number(value) };
      }

      if (name === 'currency') {
        return { ...prev, currency: value };
      }

      if (name === 'region') {
        return { ...prev, region: value };
      }

      if (name === 'channel') {
        return { ...prev, channel: value as TransactionRequest['channel'] };
      }

      return prev;
    });
  };

  const handleSimulate = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();

    const selectedMerchant =
      merchants.find((entry) => entry.id === draft.merchantId) ?? merchants[0];

    const scores = calculateRoutingScores(processors, selectedMerchant, draft);
    const decision = buildRoutingDecision(scores, processors, draft);
    const primaryProcessor =
      processors.find((entry) => entry.id === decision.processorId) ??
      processors[0];

    let finalProcessor = primaryProcessor;
    let finalStatus: RoutedTransaction['status'] = 'authorized';
    let notes = decision.reasoning.join(' ');
    let fallbackUsed = false;

    if (decision.conflictDetected) {
      const viableFallback = decision.fallbackProcessorIds
        .map((processorId) =>
          processors.find((entry) => entry.id === processorId),
        )
        .filter((entry): entry is PaymentProcessor => Boolean(entry))
        .find(
          (entry) =>
            entry.status === 'online' &&
            entry.currentThroughput + draft.amount <= entry.maxThroughput,
        );

      if (viableFallback) {
        finalProcessor = viableFallback;
        finalStatus = 'rerouted';
        notes = `Auto-resolved conflict on ${primaryProcessor.name}; rerouted to ${viableFallback.name}. ${decision.reasoning.join(
          ' ',
        )}`;
        fallbackUsed = true;
      } else {
        finalStatus = 'failed';
        notes = `Escalated conflict: ${primaryProcessor.name} exceeded safe window and no fallback was eligible. Manual intervention required.`;
      }
    }

    const fee =
      finalProcessor.baseFee + (finalProcessor.variableFee / 100) * draft.amount;

    const newTransaction: RoutedTransaction = {
      ...draft,
      id: randomId(),
      processorId: finalProcessor.id,
      timestamp: new Date().toISOString(),
      status: finalStatus,
      notes,
      feeApplied: Number(fee.toFixed(2)),
    };

    const baseUpdate = updateThroughputSnapshot(
      processors,
      primaryProcessor.id,
      decision.conflictDetected ? 0 : draft.amount,
    );
    const updatedProcessors = updateThroughputSnapshot(
      baseUpdate,
      finalProcessor.id,
      draft.amount,
    );

    setProcessors(updatedProcessors);
    setTransactions((prev) => [newTransaction, ...prev].slice(0, 40));
    setDecisionContext({
      request: draft,
      merchant: selectedMerchant,
      scores,
      decision,
      primaryProcessor,
      finalProcessor,
      fallbackUsed,
    });
  };

  const primaryScoreValue = decisionContext
    ? decisionContext.scores.find(
        (entry) =>
          entry.processorId === decisionContext.primaryProcessor.id,
      )?.score
    : undefined;

  return (
    <div className={styles.page}>
      <div className={styles.shell}>
        <header className={styles.header}>
          <div>
            <span className={styles.badge}>AegisPay · Payment Intelligence Mesh</span>
            <h1>
              Multi-merchant orchestration with adaptive smart routing and conflict
              management.
            </h1>
            <p>
              Monitor processor health, orchestrate payment distribution and
              simulate routing strategies with automated conflict resolution
              guardrails.
            </p>
          </div>
          <div className={styles.headerStats}>
            <div>
              <span>Active processors</span>
              <strong>{activeProcessors.length}</strong>
            </div>
            <div>
              <span>Merchants</span>
              <strong>{merchants.length}</strong>
            </div>
            <div>
              <span>Live reroute rate</span>
              <strong>{percentageFormatter.format(rerouteRate)}</strong>
            </div>
          </div>
        </header>

        <main className={styles.main}>
          <section className={styles.metricGrid}>
            <article className={styles.metricCard}>
              <span>Network volume (rolling)</span>
              <strong>{currencyFormatter.format(totalVolume)}</strong>
              <small>Across {transactions.length} recent transactions.</small>
            </article>
            <article className={styles.metricCard}>
              <span>Average fee per transaction</span>
              <strong>{feeFormatter.format(averageFee)}</strong>
              <small>Weighted by smart routing decisions.</small>
            </article>
            <article className={styles.metricCard}>
              <span>Auto-resolution rate</span>
              <strong>
                {percentageFormatter.format(1 - (rerouteRate + declineRate))}
              </strong>
              <small>Share of transactions without intervention.</small>
            </article>
            <article className={styles.metricCardWarning}>
              <span>Conflict escalation</span>
              <strong>{percentageFormatter.format(declineRate)}</strong>
              <small>Transactions awaiting manual recovery.</small>
            </article>
          </section>

          <section className={styles.dashboardGrid}>
            <div className={styles.routingWorkbench}>
              <div className={styles.sectionHead}>
                <h2>Smart routing simulator</h2>
                <p>
                  Test orchestration outcomes per merchant profile. Algorithm
                  balances throughput, reliability, fees and compliance footprints.
                </p>
              </div>

              <form className={styles.form} onSubmit={handleSimulate}>
                <div className={styles.fieldRow}>
                  <label>
                    Merchant
                    <select
                      value={draft.merchantId}
                      onChange={(event) =>
                        handleDraftChange('merchantId', event.target.value)
                      }
                    >
                      {merchants.map((entry) => (
                        <option key={entry.id} value={entry.id}>
                          {entry.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Amount
                    <input
                      type="number"
                      min={1}
                      step={10}
                      value={draft.amount}
                      onChange={(event) =>
                        handleDraftChange('amount', event.target.value)
                      }
                    />
                  </label>
                  <label>
                    Currency
                    <select
                      value={draft.currency}
                      onChange={(event) =>
                        handleDraftChange('currency', event.target.value)
                      }
                    >
                      {merchantCurrencies.map((currency) => (
                        <option key={currency} value={currency}>
                          {currency}
                        </option>
                      ))}
                    </select>
                  </label>
                </div>

                <div className={styles.fieldRow}>
                  <label>
                    Channel
                    <select
                      value={draft.channel}
                      onChange={(event) =>
                        handleDraftChange('channel', event.target.value)
                      }
                    >
                      {Object.entries(CHANNEL_LABEL).map(([value, label]) => (
                        <option key={value} value={value}>
                          {label}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label>
                    Region
                    <select
                      value={draft.region}
                      onChange={(event) =>
                        handleDraftChange('region', event.target.value)
                      }
                    >
                      {merchantRegions.map((region) => (
                        <option key={region} value={region}>
                          {region.toUpperCase()}
                        </option>
                      ))}
                    </select>
                  </label>
                  <label className={styles.riskField}>
                    Risk score
                    <div>
                      <input
                        type="range"
                        min={0}
                        max={1}
                        step={0.01}
                        value={draft.riskScore}
                        onChange={(event) =>
                          handleDraftChange('riskScore', event.target.value)
                        }
                      />
                      <span>{(draft.riskScore * 100).toFixed(0)} / 100</span>
                    </div>
                  </label>
                </div>

                <button type="submit" className={styles.submit}>
                  Execute smart routing
                </button>
              </form>

              {decisionContext && (
                <div className={styles.decisionWrapper}>
                  <div className={styles.decisionSummary}>
                    <div>
                      <span>Primary selection</span>
                      <strong>{decisionContext.primaryProcessor.name}</strong>
                      <small>
                        Composite score:{' '}
                        {primaryScoreValue !== undefined
                          ? primaryScoreValue.toFixed(2)
                          : '—'}
                      </small>
                    </div>
                    <div>
                      <span>Final processor</span>
                      <strong>{decisionContext.finalProcessor.name}</strong>
                      <small>
                        {decisionContext.fallbackUsed
                          ? 'Fallback engaged'
                          : 'Primary honored'}
                      </small>
                    </div>
                    <div>
                      <span>Projected fee</span>
                      <strong>
                        {feeFormatter.format(
                          decisionContext.finalProcessor.baseFee +
                            (decisionContext.finalProcessor.variableFee / 100) *
                              decisionContext.request.amount,
                        )}
                      </strong>
                      <small>
                        ~{decisionContext.decision.expectedLatency}
                        ms latency window
                      </small>
                    </div>
                  </div>

                  <div className={styles.reasoning}>
                    {decisionContext.decision.reasoning.map((line) => (
                      <p key={line}>{line}</p>
                    ))}
                  </div>

                  <div className={styles.scoreTableWrapper}>
                    <table>
                      <thead>
                        <tr>
                          <th>Processor</th>
                          <th>Score</th>
                          <th>Fee efficiency</th>
                          <th>Load headroom</th>
                          <th>Reliability</th>
                          <th>Flags</th>
                        </tr>
                      </thead>
                      <tbody>
                        {decisionContext.scores
                          .slice()
                          .sort((a, b) => b.score - a.score)
                          .map((score) => {
                            const processor = processors.find(
                              (entry) => entry.id === score.processorId,
                            );
                            if (!processor) return null;
                            return (
                              <tr
                                key={score.processorId}
                                className={
                                  score.processorId ===
                                  decisionContext.finalProcessor.id
                                    ? styles.scoreActive
                                    : undefined
                                }
                              >
                                <td>
                                  <span>{processor.name}</span>
                                  <small>{processor.status.toUpperCase()}</small>
                                </td>
                                <td>{score.score.toFixed(2)}</td>
                                <td>{(score.normalizedFee * 100).toFixed(0)}%</td>
                                <td>{(score.normalizedLoad * 100).toFixed(0)}%</td>
                                <td>
                                  {(score.normalizedReliability * 100).toFixed(1)}%
                                </td>
                                <td>
                                  {score.notes.length
                                    ? score.notes.join(', ')
                                    : '—'}
                                </td>
                              </tr>
                            );
                          })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
            </div>

            <div className={styles.processorStack}>
              <div className={styles.sectionHead}>
                <h2>Processor mesh health</h2>
                <p>
                  Continuous scoring of latency windows, throughput utilisation and
                  recent conflict activity across the orchestration fabric.
                </p>
              </div>

              <table className={styles.processorTable}>
                <thead>
                  <tr>
                    <th>Processor</th>
                    <th>Load</th>
                    <th>Reliability</th>
                    <th>Latency</th>
                    <th>Conflicts</th>
                    <th>Coverage</th>
                  </tr>
                </thead>
                <tbody>
                  {processors.map((processor) => {
                    const load =
                      (processor.currentThroughput / processor.maxThroughput) *
                      100;
                    return (
                      <tr key={processor.id}>
                        <td>
                          <div className={styles.processorName}>
                            <span>{processor.name}</span>
                            <small className={styles[`status${processor.status}`]}>
                              {processor.status.toUpperCase()}
                            </small>
                          </div>
                        </td>
                        <td>
                          <div className={styles.progressBar}>
                            <div
                              style={{ width: `${Math.min(100, load)}%` }}
                              className={
                                load > 92
                                  ? styles.progressCritical
                                  : load > 75
                                  ? styles.progressElevated
                                  : styles.progressNormal
                              }
                            />
                          </div>
                          <small>{load.toFixed(0)}% utilised</small>
                        </td>
                        <td>{(processor.reliability * 100).toFixed(2)}%</td>
                        <td>{Math.round(processor.latency)} ms</td>
                        <td>{processor.conflictCount}</td>
                        <td>{processor.regions.map((region) => region.toUpperCase()).join(' · ')}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>

              <div className={styles.conflictFeed}>
                <h3>Recent conflict recovery</h3>
                <ul>
                  {processors.flatMap((processor) =>
                    processor.recentConflicts.map((conflict) => ({
                      ...conflict,
                      processor: processor.name,
                    })),
                  )
                    .slice(0, 6)
                    .map((conflict) => (
                      <li key={`${conflict.id}-${conflict.merchantId}`}>
                        <div>
                          <strong>{conflict.processor}</strong>
                          <span>{conflict.id}</span>
                        </div>
                        <div>
                          <span>Merchant · {conflict.merchantId}</span>
                          <span>
                            Resolved {new Date(conflict.resolvedAt).toLocaleString()}
                          </span>
                        </div>
                      </li>
                    ))}
                </ul>
              </div>
            </div>
          </section>

          <section className={styles.tables}>
            <div className={styles.merchantTableWrapper}>
              <div className={styles.sectionHead}>
                <h2>Merchant matrix</h2>
                <p>
                  Risk telemetry and preferred processor pairings guiding routing
                  priorities per merchant vertical.
                </p>
              </div>
              <table>
                <thead>
                  <tr>
                    <th>Merchant</th>
                    <th>Vertical</th>
                    <th>Avg ticket</th>
                    <th>Monthly volume</th>
                    <th>Chargeback</th>
                    <th>Preferences</th>
                  </tr>
                </thead>
                <tbody>
                  {merchants.map((entry) => (
                    <tr key={entry.id}>
                      <td>
                        <strong>{entry.name}</strong>
                        <small>{entry.id}</small>
                      </td>
                      <td>{entry.vertical}</td>
                      <td>${entry.averageTicket.toFixed(0)}</td>
                      <td>{currencyFormatter.format(entry.volumeThisMonth)}</td>
                      <td>{(entry.chargebackRate * 100).toFixed(2)}%</td>
                      <td>{entry.preferredProcessors.join(', ')}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className={styles.transactionLogWrapper}>
              <div className={styles.sectionHead}>
                <h2>Live transaction journal</h2>
                <p>
                  Stream of orchestrated payments with routing context and
                  automated conflict annotations.
                </p>
              </div>
              <ul className={styles.transactionList}>
                {transactions.slice(0, 12).map((transaction) => {
                  const merchantEntry = merchants.find(
                    (entry) => entry.id === transaction.merchantId,
                  );
                  return (
                    <li key={transaction.id}>
                      <div className={styles.transactionHeader}>
                        <strong>{transaction.id}</strong>
                        <span>{new Date(transaction.timestamp).toLocaleString()}</span>
                      </div>
                      <div className={styles.transactionDetails}>
                        <span>
                          {merchantEntry?.name ?? transaction.merchantId} ·{' '}
                          {transaction.currency} {transaction.amount.toLocaleString()}
                        </span>
                        <span>
                          Routed via{' '}
                          <strong>
                            {
                              processors.find(
                                (processor) =>
                                  processor.id === transaction.processorId,
                              )?.name
                            }
                          </strong>
                        </span>
                      </div>
                      <div className={styles.transactionMeta}>
                        <span className={styles[`statusTag${transaction.status}`]}>
                          {transaction.status.toUpperCase()}
                        </span>
                        <span>
                          {CHANNEL_LABEL[transaction.channel] ?? transaction.channel}
                        </span>
                        <span>Risk {Math.round(transaction.riskScore * 100)}</span>
                        <span>Fee {feeFormatter.format(transaction.feeApplied)}</span>
                      </div>
                      <p className={styles.transactionNotes}>{transaction.notes}</p>
                    </li>
                  );
                })}
              </ul>
            </div>
          </section>
        </main>
      </div>
    </div>
  );
}
