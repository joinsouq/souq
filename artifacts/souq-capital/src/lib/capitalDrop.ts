// What dropping a card on another column of the Capital pipeline does.
// Kept apart from the page so the tests can check every pair of columns.

type Step = "requested" | "docs" | "diligence" | "approved" | "sent" | "declined";
export type CapDrop =
  | { do: "move" }                                       // just move it
  | { do: "ask"; say: string }                           // move it once they say yes
  | { do: "form"; form: "approve" | "sent" }             // needs an amount first: open the request there
  | { do: "no"; say: string }                            // not from here, and why
  | null;                                                // dropped where it already was

export type CapDropOn = {
  company: string; kind: "application" | "draw"; canDecide: boolean;
  contactName: string | null; contactEmail: string | null;
  /** The desk already emailed this client their upload link. */
  linkSent: boolean;
};

export function capitalDrop(from: Step, to: Step, r: CapDropOn): CapDrop {
  if (from === to) return null;
  // Taking money back off the record is a correction, not a step, so it's a deliberate click in the request.
  if (from === "sent") return { do: "no", say: `${r.company} is recorded as money sent. To change that, open it and press "Not sent after all".` };
  if ((to === "approved" || to === "sent" || from === "approved") && !r.canDecide) return { do: "no", say: "Approving and marking money sent are for the capital approvers." };
  if (to === "sent") return from === "approved" ? { do: "form", form: "sent" } : { do: "no", say: `Approve ${r.company} first. Money can only be marked sent on an approved request.` };
  if (to === "approved") return from === "diligence" ? { do: "form", form: "approve" } : { do: "no", say: `Take ${r.company} through due diligence first, then approve it.` };

  const undo = from === "approved" ? `This takes back ${r.company}'s approval. ` : "";
  if (to === "docs") {
    if (!r.contactEmail) return { do: "no", say: `${r.company} has no contact email, so there's nowhere to send the upload link. Open the deal, add it under Details, then drag it again.` };
    // A first round gets its link once; each draw gets its own email.
    if (r.kind === "draw" || !r.linkSent) return { do: "ask", say: `${undo}Email ${r.contactName || r.company} (${r.contactEmail}) their document upload link?` };
  }
  return undo ? { do: "ask", say: `${undo}Go ahead?` } : { do: "move" };
}
