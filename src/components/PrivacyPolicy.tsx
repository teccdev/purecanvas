import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import {
    isDataSharingEnabled,
    setDataSharingEnabled,
} from "@/lib/analytics";

/**
 * Short, plain-language privacy policy. Linked from the footer at /privacy.
 * Keep claims literal. Analytics are first-party and cookie-free. Free AI
 * counters store a hash of the IP, not the IP itself.
 */
export function PrivacyPolicy() {
    const [sharing, setSharing] = useState(isDataSharingEnabled);

    useEffect(() => {
        const previous = document.title;
        document.title = "Privacy Policy — PureCanvas";

        // Match the editor's saved theme on this standalone page.
        const root = document.documentElement;
        let stored: string | null = null;
        try {
            stored = localStorage.getItem("purecanvas-theme");
        } catch {
            /* storage unavailable */
        }
        const theme = stored === "light" ? "light" : "dark";
        root.classList.toggle("dark", theme === "dark");
        root.style.colorScheme = theme;

        return () => {
            document.title = previous;
        };
    }, []);

    return (
        <main className="min-h-screen bg-background text-foreground">
            <div className="mx-auto max-w-2xl px-5 py-14 sm:py-20">
                <a
                    href="/"
                    className="text-sm text-muted-foreground underline-offset-4 transition-colors hover:text-foreground hover:underline"
                >
                    ← Back to PureCanvas
                </a>
                <h1 className="mt-8 text-3xl font-semibold tracking-tight">
                    Privacy Policy
                </h1>
                <p className="mt-2 text-sm text-muted-foreground">
                    Last updated November 2026
                </p>

                <div className="mt-8 space-y-5 text-[15px] leading-7 text-muted-foreground">
                    <p>
                        PureCanvas is local-first. The projects and images you
                        create or add stay in your browser’s storage and are
                        never uploaded to us.
                    </p>
                    <p>
                        We collect anonymous usage data to understand how the
                        app is used: the pages you visit, the site or campaign
                        that referred you, your approximate country, browser and
                        device type, and a random ID kept in your browser to
                        count unique visitors. We also record whether a visit
                        lasted more than a few seconds or involved interaction.
                    </p>
                    <p>
                        Our analytics use no cookies, do not store your IP
                        address, and are not used for advertising or cross-site
                        tracking. If your browser sends Do Not Track or Global
                        Privacy Control, analytics are skipped.
                    </p>
                    <p>
                        Stock image searches are sent through our server to
                        Pixabay; Pixabay’s own privacy policy applies to those
                        requests. Aggregated analytics are kept for up to 13
                        months.
                    </p>
                    <p>
                        Using Edit with AI sends that message and the current
                        design to the provider. PureCanvas does not save those
                        prompts or designs, and does not use them for training.
                        Chat text stays in the tab until you reload or turn AI
                        off. The free assistant is OpenRouter, and OpenRouter’s
                        policy applies to those requests. An API key you add is
                        sent to the provider you chose; that request passes
                        through PureCanvas and is not stored. The key remains
                        in your browser. Free AI keeps a counter for the
                        current minute (10), hour (100), and UTC day (200),
                        each keyed by a hash of your IP address. A separate
                        short-lived flag uses that same hash when requests
                        arrive in a burst, repeat, or on a fixed interval. The
                        IP and the prompt are not stored in these counters. The
                        minute, hour, and day counters expire on that schedule,
                        and the flag expires within a few minutes. This is
                        separate from analytics, which do not store an IP
                        address.
                    </p>
                    <div className="rounded-xl border border-border bg-muted/40 p-5 sm:p-6">
                        {sharing ? (
                            <Button
                                className="h-12 w-full text-[15px] font-semibold"
                                onClick={() => {
                                    setDataSharingEnabled(false);
                                    setSharing(false);
                                }}
                            >
                                Turn off all data sharing
                            </Button>
                        ) : (
                            <>
                                <p className="text-sm text-foreground" role="status">
                                    Data sharing is off. New visits are not
                                    recorded.
                                </p>
                                <button
                                    type="button"
                                    className="mt-2 text-xs text-muted-foreground underline underline-offset-4 transition-colors hover:text-foreground"
                                    onClick={() => {
                                        setDataSharingEnabled(true);
                                        setSharing(true);
                                    }}
                                >
                                    Turn data sharing back on
                                </button>
                            </>
                        )}
                    </div>
                    <p>
                        Questions?{" "}
                        <a
                            className="underline underline-offset-4 hover:text-foreground"
                            href="mailto:help@purecanvas.app"
                        >
                            help@purecanvas.app
                        </a>
                    </p>
                </div>
            </div>
        </main>
    );
}
