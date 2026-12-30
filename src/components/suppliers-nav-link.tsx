"use client";

import Link from "next/link";
import { useComplexContext } from "@/components/complex-context";
import { NavUploadStatusDot } from "@/components/nav-upload-status-dot";
import { CBRE_CHAIN_ID } from "@/lib/constants";

/** The suppliers tab, shown only while a CBRE complex is selected. */
export function SuppliersNavLink({ label, className }: { label: string; className: string }) {
  const { selectedComplex } = useComplexContext();
  if (selectedComplex?.chainId !== CBRE_CHAIN_ID) return null;
  return (
    <Link href="/suppliers" className={className}>
      <span className="min-w-0 truncate">{label}</span>
      <NavUploadStatusDot section="suppliers" />
    </Link>
  );
}
