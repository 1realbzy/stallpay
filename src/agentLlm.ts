import { config } from "./config.ts";
import type { AgentDecision, AgentObservation } from "./agentDecide.ts";

export async function enrichDecision(decision: AgentDecision, observation: AgentObservation): Promise<AgentDecision> {
  if (decision.action === "noop") return decision;
  if (!config.llmApiKey) return decision;

  try {
    const body = {
      model: config.llmModel || "gpt-4o-mini",
      temperature: 0,
      messages: [
        {
          role: "system",
          content:
            "You explain a payment-reconciliation decision in one short sentence for a Ghana shop seller. Do not change the action. Do not tell the seller to send money automatically. Return JSON {\"reason\":\"...\"} only.",
        },
        {
          role: "user",
          content: JSON.stringify({
            action: decision.action,
            ruleReason: decision.reason,
            observation: {
              kind: observation.kind,
              invoiceMemo: observation.invoice?.memo,
              invoiceStatus: observation.invoice?.status,
              expectedXlm: observation.invoice?.amountXlm,
              paidXlm: observation.invoice?.paidXlm,
              paymentAmount: observation.payment?.amount,
              paymentMemo: observation.payment?.memo,
            },
          }),
        },
      ],
    };

    const response = await fetch(config.llmApiUrl || "https://api.openai.com/v1/chat/completions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${config.llmApiKey}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok) return decision;

    const data = (await response.json()) as { choices?: { message?: { content?: string } }[] };
    const content = data.choices?.[0]?.message?.content ?? "";
    const match = content.match(/\{[\s\S]*\}/);
    if (!match) return decision;
    const parsed = JSON.parse(match[0]) as { reason?: string };
    const reason = typeof parsed.reason === "string" ? parsed.reason.trim() : "";
    if (reason.length < 12 || reason.length > 400) return decision;
    return { ...decision, reason, decidedBy: "llm" };
  } catch {
    return decision;
  }
}
