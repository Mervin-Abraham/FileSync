"use client";

import { Loader2 } from "lucide-react";
import { useState } from "react";
import { ErrorNote, StepFrame } from "@/components/step-frame";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { useAppState, useController } from "@/lib/use-app";

export function JoinStep() {
  const app = useController();
  const { busy, error, job } = useAppState();
  const [text, setText] = useState("");
  const reconnecting = job?.phase === "lost";
  return (
    <StepFrame
      back
      title={reconnecting ? "Reconnect to continue" : "Open the sender's link"}
      intro={
        reconnecting
          ? "Your progress is kept. Open the same link again, or paste it here, and the transfer carries on where it stopped."
          : "Opening the sender's link is enough: this page starts receiving by itself. If you cannot open it, paste it here."
      }
    >
      <Textarea
        value={text}
        onChange={(e) => setText(e.target.value)}
        rows={4}
        placeholder="Paste the link here"
        aria-label="Link from the sender"
        className="font-mono text-xs break-all"
      />
      <ErrorNote message={error} />
      <Button
        size="lg"
        onClick={() => void app.join(text)}
        disabled={!text.trim() || busy}
      >
        {busy ? <Loader2 className="animate-spin" /> : null}
        Open link
      </Button>
    </StepFrame>
  );
}

export function PasswordStep() {
  const app = useController();
  const { busy, error } = useAppState();
  const [password, setPassword] = useState("");
  return (
    <StepFrame
      back
      title="This link needs a password"
      intro="The sender chose a password for these files. They should have told you separately from the link."
    >
      <form
        className="max-w-md space-y-4"
        onSubmit={(e) => {
          e.preventDefault();
          void app.submitPassword(password);
        }}
      >
        <Input
          type="password"
          value={password}
          onChange={(e) => setPassword(e.target.value)}
          placeholder="Password"
          aria-label="Password"
          autoComplete="off"
        />
        <ErrorNote message={error} />
        <Button size="lg" type="submit" disabled={!password || busy}>
          {busy ? <Loader2 className="animate-spin" /> : null}
          Continue
        </Button>
      </form>
    </StepFrame>
  );
}
