"use client";

import {
  Check,
  Copy,
  Mail,
  MessageCircle,
  QrCode as QrIcon,
  Share2,
} from "lucide-react";
import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";

// The QR library is only fetched when someone asks for the code.
const QrCode = dynamic(() => import("./qr-code").then((m) => m.QrCode), {
  ssr: false,
});

export function CopyField({ label, value, qrLabel, share }) {
  const [copied, setCopied] = useState(false);
  const [showQr, setShowQr] = useState(false);

  const [failed, setFailed] = useState(false);
  const [canShare, setCanShare] = useState(false);
  useEffect(() => setCanShare(typeof navigator.share === "function"), []);

  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setFailed(false);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setFailed(true); // the browser refused: the text below selects with one click, then Ctrl+C
    }
  }

  return (
    <div className="space-y-3">
      <Textarea
        readOnly
        value={value}
        rows={3}
        aria-label={label}
        className="font-mono text-xs break-all select-all"
      />
      <div className="flex flex-wrap items-center gap-2">
        <Button
          onClick={copy}
          variant={copied ? "secondary" : "default"}
          size="sm"
        >
          {copied ? <Check /> : <Copy />}
          {copied ? "Copied" : "Copy"}
        </Button>
        {share && canShare && (
          <Button
            variant="outline"
            size="sm"
            onClick={() =>
              void navigator
                .share({ title: share.subject, text: value })
                .catch(() => undefined)
            }
          >
            <Share2 />
            Share…
          </Button>
        )}
        {share && (
          <Button variant="outline" size="sm" asChild>
            <a
              href={`mailto:?subject=${encodeURIComponent(share.subject)}&body=${encodeURIComponent(`${share.intro}\n\n${value}`)}`}
            >
              <Mail />
              Email
            </a>
          </Button>
        )}
        {share && (
          <Button variant="outline" size="sm" asChild>
            <a
              href={`https://wa.me/?text=${encodeURIComponent(`${share.intro}\n\n${value}`)}`}
              target="_blank"
              rel="noopener noreferrer"
            >
              <MessageCircle />
              WhatsApp
            </a>
          </Button>
        )}
        {qrLabel && (
          <Button
            variant="outline"
            size="sm"
            onClick={() => setShowQr((v) => !v)}
            aria-expanded={showQr}
          >
            <QrIcon />
            {showQr ? "Hide QR code" : "Show QR code"}
          </Button>
        )}
        <span className="text-muted-foreground text-xs">
          {value.length.toLocaleString("en")} characters
        </span>
        {failed && (
          <span className="text-attention text-xs" role="alert">
            The browser would not copy it. Click the text once to select it all,
            then press Ctrl+C.
          </span>
        )}
      </div>
      {showQr && (
        <div className="pt-1">
          <QrCode text={value} label={qrLabel} />
          <p className="text-muted-foreground mt-2 max-w-sm text-xs">
            Scan this with the other person's phone camera if you are in the
            same room. Otherwise copy the text.
          </p>
        </div>
      )}
    </div>
  );
}
