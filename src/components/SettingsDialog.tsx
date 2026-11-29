import { useSyncExternalStore, type CSSProperties } from "react"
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
import { Textarea } from "@/components/ui/textarea"
import { DEFAULT_AI_BASE_URL, getAiSettings, setAiSettings, subscribeAiSettings } from "@/lib/ai/settings"
import { DEFAULT_DESIGN_SKILL, MAX_SKILL_CHARS } from "@/lib/ai/skill"
import { cn } from "@/lib/utils"

const fixedTextarea = { fieldSizing: "fixed" } as CSSProperties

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
      <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-md">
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
          <div className="flex flex-col gap-1.5">
            <div className="flex items-center justify-between gap-2">
              <Label htmlFor="ai-skill">Design skill</Label>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={settings.skill === DEFAULT_DESIGN_SKILL}
                onClick={() => setAiSettings({ skill: DEFAULT_DESIGN_SKILL })}
              >
                Revert
              </Button>
            </div>
            <Textarea
              id="ai-skill"
              value={settings.skill}
              maxLength={MAX_SKILL_CHARS}
              spellCheck={false}
              style={fixedTextarea}
              onChange={(event) => setAiSettings({ skill: event.target.value })}
              className="h-64 min-h-40 resize-y overflow-y-auto font-mono text-xs"
            />
            <p className="text-xs text-muted-foreground">
              Added to every AI request. Describe the visual rules the assistant should follow.
            </p>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
