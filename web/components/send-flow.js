"use client";

import { FileUp, FolderOpen, Link2, Loader2, MapPin } from "lucide-react";
import { useState } from "react";
import { ConnectNet } from "@/components/connect-net";
import { CopyField } from "@/components/copy-field";
import { PeersPanel, StageGlobe } from "@/components/stage";
import { ErrorNote, StepFrame } from "@/components/step-frame";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { formatBytes, formatCount } from "@/lib/format";
import { useAppState, useController } from "@/lib/use-app";

const pickerButton =
  "peer-focus-visible:border-ring peer-focus-visible:ring-ring/50 peer-focus-visible:ring-[3px] cursor-pointer";

export function PickStep() {
  const app = useController();
  const { caps, error } = useAppState();
  const [over, setOver] = useState(false);
  const [pickerBlocked, setPickerBlocked] = useState(false);
  // Changing a key gives a fresh input, so choosing the same folder twice still counts.
  const [folderKey, setFolderKey] = useState(0);
  const [fileKey, setFileKey] = useState(0);
  const useFolderInput = !caps.canPickFolder || pickerBlocked;

  async function chooseFolder() {
    // If the browser's own picker is blocked (some embedded browsers), offer the plain folder chooser.
    if ((await app.chooseFolder()) === "fallback") setPickerBlocked(true);
  }

  return (
    <StepFrame
      back
      title="Choose what to send"
      intro="Pick a folder, or just a few files. They are read from your computer; nothing is uploaded anywhere."
    >
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setOver(true);
        }}
        onDragLeave={() => setOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setOver(false);
          void app.dropped(e.dataTransfer);
        }}
        className={`rounded-lg border-2 border-dashed p-8 transition-colors sm:p-12 ${over ? "border-primary bg-accent/50" : "border-input"}`}
      >
        <p className="font-serif text-2xl">Drop a folder here</p>
        <p className="text-muted-foreground mt-1 mb-6 text-sm">
          or choose it yourself:
        </p>
        {pickerBlocked && (
          <p className="text-muted-foreground mb-4 text-sm" role="status">
            This browser blocked its own folder picker. Use the folder chooser
            below instead.
          </p>
        )}
        <div className="flex flex-wrap gap-3">
          {!caps.mobile && !useFolderInput && (
            <Button size="lg" onClick={() => void chooseFolder()}>
              <FolderOpen />
              Choose a folder
            </Button>
          )}
          {!caps.mobile && useFolderInput && (
            <>
              <input
                key={folderKey}
                id="choose-folder"
                type="file"
                className="peer sr-only"
                // eslint-disable-next-line react/no-unknown-property
                webkitdirectory=""
                multiple
                onChange={(e) => {
                  if (e.target.files?.length)
                    void app.chooseFiles(Array.from(e.target.files), {
                      folder: true,
                    });
                  setFolderKey((k) => k + 1);
                }}
              />
              <Button size="lg" asChild className={pickerButton}>
                <label htmlFor="choose-folder">
                  <FolderOpen />
                  Choose a folder
                </label>
              </Button>
            </>
          )}
          <input
            key={fileKey}
            id="choose-files"
            type="file"
            className="peer sr-only"
            multiple
            onChange={(e) => {
              if (e.target.files?.length)
                void app.chooseFiles(Array.from(e.target.files));
              setFileKey((k) => k + 1);
            }}
          />
          <Button
            size="lg"
            variant={caps.mobile ? "default" : "outline"}
            asChild
            className={pickerButton}
          >
            <label htmlFor="choose-files">
              <FileUp />
              Choose files
            </label>
          </Button>
        </div>
      </div>
      <ErrorNote message={error} />
      {caps.mobile && (
        <p className="text-muted-foreground text-sm">
          Phones can send files you pick by hand. To send a whole folder, first
          copy it to a computer, then send it from there.
        </p>
      )}
    </StepFrame>
  );
}

export function ReadyStep() {
  const app = useController();
  const { source, busy, error, settings, sendAsZip } = useAppState();
  const [needPassword, setNeedPassword] = useState(false);
  const [password, setPassword] = useState("");
  const missing = needPassword && password.length < 4;
  return (
    <StepFrame
      back
      title="Ready to send"
      intro="Check this is what you meant to send, then create a link. You can give the same link to as many people as you like."
    >
      <div className="space-y-1 border-y py-5">
        <p className="font-serif text-3xl font-medium">
          {source.root || "Selected files"}
        </p>
        <p className="text-muted-foreground">
          {formatCount(source.fileCount)}{" "}
          {source.fileCount === 1 ? "file" : "files"},{" "}
          {formatBytes(source.totalBytes)}
        </p>
        {source.hadManifest && (
          <p className="text-muted-foreground pt-2 text-sm">
            This folder has FileSync dates (
            <span className="font-mono text-xs">.filesync-manifest.json</span>).
            Original file dates will travel with it.
          </p>
        )}
      </div>
      <div className="max-w-md space-y-3">
        {source.fileCount > 1 && (
          <label className="flex items-start gap-3 text-sm">
            <Switch
              checked={sendAsZip}
              onCheckedChange={(on) => app.setSendAsZip(on)}
              className="mt-0.5"
            />
            <span>
              Send as one zip file
              <span className="text-muted-foreground block">
                {source.fileCount > 50
                  ? "With this many files, one zip is easier on the other side: a single download, no browser question about saving many files, and it carries on from where it stopped if the page is closed. "
                  : "The other person gets a single zip instead of separate files. "}
                Each file is read once first to make its checksum, so sending
                starts a little later.
              </span>
            </span>
          </label>
        )}
        <label className="flex items-start gap-3 text-sm">
          <Switch
            checked={needPassword}
            onCheckedChange={setNeedPassword}
            className="mt-0.5"
          />
          <span>
            Ask for a password
            <span className="text-muted-foreground block">
              Anyone who gets the link also needs the password. Tell it to them
              another way, not in the same message.
            </span>
          </span>
        </label>
        {needPassword && (
          <Input
            type="text"
            value={password}
            onChange={(e) => setPassword(e.target.value)}
            placeholder="At least 4 characters"
            aria-label="Password"
            autoComplete="off"
          />
        )}
        <label className="flex items-start gap-3 text-sm">
          <Switch
            checked={settings.requireApproval}
            onCheckedChange={(v) => app.setRequireApproval(v)}
            className="mt-0.5"
          />
          <span>
            Let each person in by hand
            <span className="text-muted-foreground block">
              Nothing is sent, and no connection is made, until you press Let in
              for that person.
            </span>
          </span>
        </label>
        <label className="flex items-start gap-3 text-sm">
          <Switch
            checked={settings.shareLocation}
            onCheckedChange={(v) => app.updateSettings({ shareLocation: v })}
            className="mt-0.5"
          />
          <span>
            Show roughly where I am
            <span className="text-muted-foreground block">
              People who connect see the main city of your time zone on the
              globe, and you see theirs. It is sent only to them, over the
              encrypted connection, never to a server.
            </span>
          </span>
        </label>
      </div>
      <ErrorNote message={error} />
      <div className="flex flex-wrap gap-3">
        <Button
          size="lg"
          onClick={() => void app.createLink(needPassword ? password : "")}
          disabled={busy || missing}
        >
          {busy ? <Loader2 className="animate-spin" /> : <Link2 />}
          Create link
        </Button>
        <Button size="lg" variant="ghost" onClick={() => app.startSend()}>
          Choose something else
        </Button>
      </div>
    </StepFrame>
  );
}

export function LinkStep() {
  const { link, error, place } = useAppState();
  const withPassword = link.url.includes("&p=1");
  return (
    <StepFrame
      back
      wide
      title="Send them this link"
      intro="When someone opens it, they start receiving by themselves. Nothing to paste back, and you can give the same link to as many people as you like."
    >
      <div className="grid items-center gap-8 lg:grid-cols-[1.1fr_1fr]">
        <div className="space-y-6">
          <CopyField
            label="Link"
            value={link.url}
            qrLabel="QR code for the link"
            share={{
              subject: "Files for you",
              intro: "Open this link in Chrome or Edge to receive my files:",
            }}
          />
          <p
            className="text-muted-foreground flex items-center gap-2 text-sm"
            role="status"
          >
            <Loader2 className="animate-spin" size={16} />
            Waiting for someone to open it. Keep this page open.
          </p>
          <PeersPanel invite={false} />
          <ul className="text-muted-foreground max-w-prose list-disc space-y-1.5 pl-5 text-sm">
            {withPassword && (
              <li>They will be asked for the password you chose.</li>
            )}
            <li>
              {withPassword
                ? "Only someone with both the link and the password can receive the files. Send the password a different way from the link."
                : "No password is set, so anyone who opens this link can receive the files. For anything private, go back and ask for a password, and send it a different way from the link."}
            </li>
            <li>
              The part after the # sign never leaves your browser. It is the key
              that keeps the connection private.
            </li>
            <li className="flex items-start gap-1.5 list-none -ml-5">
              <MapPin size={14} className="mt-0.5 shrink-0" aria-hidden />
              {place
                ? `People who connect see ${place.city} on the globe: the main city of your time zone, not your address.`
                : "Your location is hidden. People who connect do not see where you are."}
            </li>
          </ul>
          <ErrorNote message={error} />
        </div>
        <StageGlobe pinging className="mx-auto w-full max-w-[520px]" />
      </div>
    </StepFrame>
  );
}

export function ConnectingStep() {
  const { link } = useAppState();
  return (
    <StepFrame
      back
      title="Connecting…"
      intro="Setting up a private, direct connection between the two browsers. This usually takes a few seconds."
    >
      {link.stage && (
        <p className="flex items-center gap-2 font-medium" role="status">
          <Loader2 className="animate-spin" size={18} />
          {link.stage}
        </p>
      )}
      <p className="text-muted-foreground text-sm">
        If this stays here for more than half a minute, one of your networks may
        block direct connections. Try another network, or a phone hotspot.
      </p>
      <ConnectNet />
      <StageGlobe pinging className="mx-auto w-full max-w-[420px]" />
    </StepFrame>
  );
}
