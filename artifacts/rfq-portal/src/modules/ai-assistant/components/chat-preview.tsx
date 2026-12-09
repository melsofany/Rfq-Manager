/**
 * In-portal preview of the assistant's chat — «معاينة المحادثة».
 *
 * The operator judges the assistant's answers on WhatsApp today: the only way to
 * see a reply, or the new next-step chips, is to send a message from a phone.
 * This panel runs the SAME pipeline (`POST /ai-assistant/preview`, forced
 * read-only, its own sandboxed conversation) and renders the answer here, with
 * the chips drawn the way WhatsApp draws them.
 *
 * Two deliberate limits:
 * - Nothing is tappable. A tap here would be a second way to answer a question
 *   whose pending row belongs to a phone; the chips are shown, and the operator
 *   taps them on WhatsApp.
 * - The preview keeps its own history (`portal-preview:<userId>`), so a test
 *   question never appears in, or steers, a real task.
 */
import { useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Loader2, Send, Sparkles } from "lucide-react";

export interface PreviewOption {
  label: string;
  description?: string;
}

export interface PreviewTurn {
  role: "user" | "assistant";
  text: string;
  options?: PreviewOption[];
}

export interface ChatPreviewProps {
  /** Seed turns, used by the screenshot harness and by a future "last answer". */
  initialTurns?: PreviewTurn[];
}

export function ChatPreview({ initialTurns = [] }: ChatPreviewProps) {
  const [turns, setTurns] = useState<PreviewTurn[]>(initialTurns);
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function send() {
    const message = draft.trim();
    if (!message || busy) return;
    setBusy(true);
    setError(null);
    setTurns((prev) => [...prev, { role: "user", text: message }]);
    setDraft("");
    try {
      const r = await fetch("/api/ai-assistant/preview", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ message }),
      });
      if (!r.ok) {
        const body = (await r.json().catch(() => null)) as {
          error?: string;
          message?: string;
        } | null;
        setError(body?.error ?? body?.message ?? "تعذّر إرسال الرسالة");
        return;
      }
      const data = (await r.json()) as { reply?: string; options?: PreviewOption[] };
      setTurns((prev) => [
        ...prev,
        {
          role: "assistant",
          text: data.reply ?? "",
          options: data.options?.length ? data.options : undefined,
        },
      ]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "تعذّر إرسال الرسالة");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2">
          <Sparkles className="h-4 w-4" />
          معاينة المحادثة
        </CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
        <p className="text-sm text-muted-foreground">
          اسأل كما لو كنت على واتساب. الرد يظهر هنا بنفس الشكل، وأزرار الخطوة التالية تُعرض كما تظهر
          هناك. والضغط عليها يكون من واتساب. المعاينة للقراءة فقط ولا تلمس بيانات، وكل سؤال فيها
          مستقل عن الذي قبله.
        </p>

        <div className="max-h-[420px] space-y-3 overflow-y-auto rounded-md border bg-muted/30 p-3">
          {turns.length === 0 && (
            <p className="py-8 text-center text-sm text-muted-foreground">
              اكتب سؤالًا لتجربة الرد.
            </p>
          )}
          {turns.map((turn, index) => (
            <div key={index} className="space-y-1.5">
              <div
                className={
                  turn.role === "user"
                    ? "mr-auto w-fit max-w-[85%] rounded-lg bg-primary px-3 py-2 text-sm text-primary-foreground"
                    : "ml-auto w-fit max-w-[85%] whitespace-pre-wrap rounded-lg bg-background px-3 py-2 text-sm shadow-sm"
                }
              >
                {turn.text}
              </div>
              {turn.options && (
                <div className="ml-auto flex w-fit max-w-[85%] flex-wrap gap-1.5">
                  {turn.options.map((option) => (
                    <span
                      key={option.label}
                      title={option.description ?? undefined}
                      className="rounded-full border bg-background px-3 py-1 text-xs text-foreground"
                    >
                      {option.label}
                    </span>
                  ))}
                </div>
              )}
            </div>
          ))}
          {busy && (
            <div className="ml-auto flex w-fit items-center gap-2 rounded-lg bg-background px-3 py-2 text-sm text-muted-foreground shadow-sm">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              يفكّر…
            </div>
          )}
        </div>

        {error && <p className="text-sm text-destructive">{error}</p>}

        <div className="flex items-center gap-2">
          <Input
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void send();
            }}
            placeholder="اكتب سؤالك…"
            disabled={busy}
          />
          <Button onClick={() => void send()} disabled={busy || !draft.trim()} className="px-5">
            <Send className="h-4 w-4" />
          </Button>
        </div>
      </CardContent>
    </Card>
  );
}

export default ChatPreview;
