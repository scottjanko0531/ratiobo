"use client";
import Link from "next/link";
import Shell from "../../components/Shell";
import WarGame from "../../components/WarGame";

export default function WarGamePage() {
  return (
    <Shell>
      <div className="mb-6 flex items-baseline justify-between flex-wrap gap-2">
        <div>
          <h1 className="text-xl font-semibold tracking-tight">War Game</h1>
          <p className="label mt-1">Pick an event · see the projected path · not a forecast</p>
        </div>
        <div className="text-xs text-paper-dim space-x-3">
          <Link href="/simulator" className="hover:text-brass-soft underline">Regime Simulator</Link>
          <Link href="/macro" className="hover:text-brass-soft underline">Macro</Link>
        </div>
      </div>
      <WarGame />
    </Shell>
  );
}
