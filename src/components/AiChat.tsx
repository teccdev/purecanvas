import { useEffect, useState, useSyncExternalStore } from "react";
import { X } from "lucide-react";
import { sendAiEdit } from "@/lib/ai/chat";
import {
    getAiSettings,
    setAiSettings,
    subscribeAiSettings,
    type AiSettings,
} from "@/lib/ai/settings";
import { useUI } from "@/store/useUI";
import { cn } from "@/lib/utils";

const AGENT_NOTE_KEY = "purecanvas-ai-agent-note";

function notice(settings: AiSettings): string {
    if (settings.mode === "byok") {
        let host = "your provider";
        try {
            host = new URL(settings.baseUrl).host;
        } catch {
            /* keep the fallback */
        }
        return `This message goes to ${host} and is not saved.`;
    }
    return "This message goes to OpenRouter and is not saved.";
}

export function AiChat() {
    const settings = useSyncExternalStore(
        subscribeAiSettings,
        getAiSettings,
        getAiSettings,
    );
    const isMobile = useUI((s) => s.isMobile);
    const presenting = useUI((s) => s.presenting);
    const [open, setOpen] = useState(false);
    const [draft, setDraft] = useState("");
    const [busy, setBusy] = useState(false);
    const [result, setResult] = useState<string | null>(null);
    const [showAgentNote, setShowAgentNote] = useState(() => {
        try {
            return localStorage.getItem(AGENT_NOTE_KEY) !== "1";
        } catch {
            return true;
        }
    });
    const status = result ?? notice(settings);

    useEffect(() => {
        if (!open) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape") setOpen(false);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [open]);

    if (!settings.enabled || presenting) return null;

    const send = async () => {
        const message = draft.trim();
        if (!message || busy) return;
        if (
            settings.mode === "byok" &&
            (!settings.apiKey.trim() || !settings.model.trim())
        ) {
            setResult("Add an API key and model in Settings.");
            return;
        }
        setBusy(true);
        setResult("Editing…");
        try {
            const outcome = await sendAiEdit(message, (status) => setResult(status));
            setResult(outcome.status);
            if (outcome.ok) setDraft("");
        } catch {
            setResult("The assistant could not be reached.");
        } finally {
            setBusy(false);
        }
    };

    return (
        <div
            className={cn(
                "pointer-events-auto absolute left-3 z-30 flex flex-col-reverse items-start gap-2",
                isMobile
                    ? "bottom-[calc(0.75rem+env(safe-area-inset-bottom)+3.25rem)]"
                    : "bottom-[calc(0.75rem+env(safe-area-inset-bottom))]",
            )}
        >
            <button
                type="button"
                aria-expanded={open}
                onClick={() => setOpen((value) => !value)}
                className="w-fit rounded-full border border-border bg-background/85 px-3 py-2 text-xs font-medium shadow-lg backdrop-blur-md hover:bg-accent"
            >
                Edit with AI
            </button>
            {open && (
                <form
                    className="flex w-[min(24rem,calc(100vw-5.5rem))] flex-col gap-2 rounded-2xl border border-border bg-background/95 p-2 shadow-lg backdrop-blur-md"
                    onSubmit={(event) => {
                        event.preventDefault();
                        void send();
                    }}
                >
                    {showAgentNote && (
                        <div className="flex items-start gap-1 text-xs text-muted-foreground bg-muted p-2 rounded-lg">
                            <p className="flex-1">
                                You can also use your own AI agent, like Claude
                                Code or Grok Bot. Tell it to read llms.txt.
                            </p>
                            <button
                                type="button"
                                aria-label="Dismiss"
                                className="rounded-sm p-0.5 hover:text-foreground"
                                onClick={() => {
                                    try {
                                        localStorage.setItem(
                                            AGENT_NOTE_KEY,
                                            "1",
                                        );
                                    } catch {
                                        /* storage unavailable */
                                        console.warn(
                                            "Can't hide note persistently. Local Storage is unavailable.",
                                        );
                                    }
                                    setShowAgentNote(false);
                                }}
                            >
                                <X className="size-3" />
                            </button>
                        </div>
                    )}
                    <p
                        className="max-h-[42vh] overflow-y-auto whitespace-pre-wrap text-[13px] leading-relaxed text-muted-foreground"
                        role="status"
                    >
                        {status}
                    </p>
                    <input
                        value={draft}
                        disabled={busy}
                        aria-label="Message"
                        placeholder="Describe the edit"
                        onChange={(event) => setDraft(event.target.value)}
                        className="h-8 w-full rounded-lg border border-input bg-transparent px-2 text-sm outline-none focus-visible:border-ring"
                    />
                    <button
                        type="button"
                        className="self-start text-xs text-muted-foreground underline-offset-2 hover:text-foreground hover:underline"
                        onClick={() => setAiSettings({ enabled: false })}
                    >
                        Turn off AI
                    </button>
                </form>
            )}
        </div>
    );
}
