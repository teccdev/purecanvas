import { useSyncExternalStore } from "react"
import { Settings } from "lucide-react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { Switch } from "@/components/ui/switch"
import { DEFAULT_AI_BASE_URL, getAiSettings, setAiSettings, subscribeAiSettings } from "@/lib/ai/settings"
import { cn } from "@/lib/utils"

export function SettingsDialog() {
  const settings = useSyncExternalStore(subscribeAiSettings, getAiSettings, getAiSettings)

  return (
    <Dialog>
      <DialogTrigger
        render={
          <Button variant="ghost" size="icon-sm" aria-label="Settings">
            <Settings />
          </Button>
        }
      />
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Settings</DialogTitle>
        </DialogHeader>
        <div className="flex flex-col gap-4">
          <div className="flex items-center justify-between gap-3">
            <Label htmlFor="ai-enabled">Enable AI</Label>
            <Switch
              id="ai-enabled"
              checked={settings.enabled}
              onCheckedChange={(enabled) => setAiSettings({ enabled })}
            />
          </div>
          <div className="grid grid-cols-2 gap-1">
            <Button
              type="button"
              variant={settings.mode === "free" ? "secondary" : "ghost"}
              className={cn(settings.mode === "free" && "pointer-events-none")}
              onClick={() => setAiSettings({ mode: "free" })}
            >
              PureCanvas free
            </Button>
            <Button
              type="button"
              variant={settings.mode === "byok" ? "secondary" : "ghost"}
              onClick={() => setAiSettings({ mode: "byok" })}
            >
              Your own key
            </Button>
          </div>
          {settings.mode === "byok" && (
            <form className="flex flex-col gap-3" onSubmit={(event) => event.preventDefault()}>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="ai-base-url">Base URL</Label>
                <Input
                  id="ai-base-url"
                  value={settings.baseUrl}
                  placeholder={DEFAULT_AI_BASE_URL}
                  onChange={(event) => setAiSettings({ baseUrl: event.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="ai-api-key">API key</Label>
                <Input
                  id="ai-api-key"
                  type="password"
                  autoComplete="off"
                  value={settings.apiKey}
                  onChange={(event) => setAiSettings({ apiKey: event.target.value })}
                />
              </div>
              <div className="flex flex-col gap-1.5">
                <Label htmlFor="ai-model">Model</Label>
                <Input
                  id="ai-model"
                  value={settings.model}
                  placeholder="provider/model"
                  onChange={(event) => setAiSettings({ model: event.target.value })}
                />
              </div>
            </form>
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
