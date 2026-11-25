import { QrCodeIcon } from "lucide-react";
import { Button } from "@/components/ui/button";

export function AssetQrPdfLink({ assetId }: { assetId: string }) {
  return (
    <Button variant="outline" asChild>
      <a
        href={`/api/assets/${assetId}/qr-pdf`}
        target="_blank"
        rel="noreferrer"
      >
        <QrCodeIcon />
        QR Code Printout
      </a>
    </Button>
  );
}

/** The printout call to action under the asset drawer's work orders. */
export function TrackWorkOrdersSection({ assetId }: { assetId: string }) {
  return (
    <section className="mt-8 space-y-2">
      <h3 className="font-semibold">Track work orders</h3>
      <p className="text-sm text-muted-foreground">
        Print out a QR code and scan it to quickly mark work order tickets as
        completed
      </p>
      <AssetQrPdfLink assetId={assetId} />
    </section>
  );
}
