// Shipment alert rules: why a shipment is held, what is needed, and who to tag.
// Rules are checked in order and the first match wins. Wording comes from real
// DHL, UPS and FedEx updates on the China and India boards.

export const PEOPLE = {
  CHINA: ["U0BA49GKPAB"], // Grace Yang
  INDIA: ["U0CTL6QUKEG", "U09LNBLG10B"], // Lakshmi Priya, Selvaraj S
  IMPORT_CUSTOMS: ["U04RHL14HRB"], // Ricardo Vieira
};

const PAPERWORK = "Commercial invoice (value, currency, HS code, country of origin, clear description of the parts)";

// The problem is over, even if the same update also mentions the old hold.
const RESOLVED = [/released by a government agency/i, /hold on your package has been resolved/i];

// Updates that are part of normal movement, so no alert is sent.
const ROUTINE = [
  /customs clearance status updated/i,
  /clearance processing complete/i,
  /processed for clearance/i,
  /cleared customs/i,
  /clearance in progress/i,
  /package available for clearance/i,
  /international shipment release/i,
  /import scan/i,
];

const RULES = [
  {
    match: /(importer'?s|consumer or business|business) identification number|eori|\bvat (number|id)/i,
    title: "Held in customs: importer ID missing", customs: true, inward: true, severity: "high",
    why: "Customs needs the importer's identification number before it will clear the parcel.",
    needed: ["Importer's EORI, VAT or tax ID (whichever the destination country uses)", "Send it to the carrier with the tracking number"],
    owner: "Customer (importer), chased by our team",
  },
  {
    match: /(missing|improper|incomplete|incorrect|insufficient)[^.]*(paperwork|document|invoice)|(paperwork|document|invoice)[^.]*(missing|required|needed|incomplete)|document(s|ation)? (is |are )?required/i,
    title: "Held in customs: paperwork problem", customs: true, severity: "high",
    why: "The customs paperwork is missing, incomplete or incorrect.",
    needed: [PAPERWORK, "Ask the carrier exactly which document was rejected", "Send the corrected document to the carrier with the tracking number"],
    owner: "Hub logistics (shipper)",
  },
  {
    match: /import charges are due|dut(y|ies) or taxes are due|dut(y|ies)[^.]*(due|unpaid|payable)|awaiting (for )?payment|payment of shipment related fees/i,
    title: "Duties or fees to pay", customs: true, inward: true, severity: "high",
    why: "Duties, taxes or carrier fees have not been paid.",
    needed: ["Confirm who pays: the customer or Geomiq (check the shipping terms)", "Pay through the carrier's payment link or account", "Ask the carrier to release the parcel once paid"],
    owner: "Whoever the shipping terms make responsible for duties",
  },
  {
    match: /government agency|customs (exam|inspection)|held by customs|held in customs|customs hold/i,
    title: "Held by customs or a government agency", customs: true, severity: "high",
    why: "An official agency is reviewing the parcel. The carrier has not said what it is checking.",
    needed: ["Ask the carrier which agency is holding it and whether they need anything", `Have ready: ${PAPERWORK}`, "Material and end-use details of the parts, in case they are asked for"],
    owner: "Carrier to give the reason, chased by our team",
  },
  {
    match: /restricted commodity|prohibited/i,
    title: "Flagged as restricted goods", customs: true, severity: "high",
    why: "The carrier has flagged the contents as a restricted commodity.",
    needed: ["Full description, material, HS code and end use of the parts", "Ask the carrier whether a licence or declaration is required"],
    owner: "Hub logistics (shipper)",
  },
  {
    match: /clearing agency is experiencing technical/i,
    title: "Customs system fault", customs: true, severity: "medium",
    why: "The customs agency's system is down, so the carrier cannot send the clearance data.",
    needed: ["Nothing from us yet", "Check with the carrier if there is no movement in 24 hours"],
    owner: "Customs agency and carrier",
  },
  {
    match: /cleared and delivered by broker|broker/i,
    title: "Customs clearance with a broker", customs: true, inward: true, severity: "medium",
    why: "A customs broker is handling clearance and delivery instead of the carrier.",
    needed: ["Confirm who the broker is and that they have the paperwork", "Tell the customer that delivery will come through the broker"],
    owner: "Broker, chased by our team",
  },
  {
    match: /clearance (delay|event|required|exception)|customs clearance delay|delay[^.]*(customs|clearance)/i,
    title: "Customs clearance delayed", customs: true, severity: "high",
    why: "Clearance has been interrupted. The carrier has not given the reason.",
    needed: ["Call the carrier for the exact reason and what they need", `Have ready: ${PAPERWORK}`],
    owner: "Carrier to give the reason, chased by our team",
  },
  {
    match: /further consignee information/i,
    title: "Customer details needed", customs: false, severity: "high",
    why: "The carrier needs more information about the customer receiving the parcel.",
    needed: ["Ask the carrier what is missing (contact, phone, address or tax ID)", "Get it from the customer and send it to the carrier"],
    owner: "Customer, chased by our team",
  },
  {
    match: /refused|returned to (the )?sender/i,
    title: "Refused or being returned", customs: false, severity: "high",
    why: "The receiver refused the parcel, or it is on its way back to the sender.",
    needed: ["Contact the customer to find out why", "Ask the carrier to stop the return and redeliver, if the customer still wants it"],
    owner: "Customer and our team",
  },
  {
    match: /shipment is on hold|\bon hold\b/i,
    title: "Shipment on hold", customs: false, severity: "medium",
    why: "The carrier has put it on hold without giving a reason. It could be customs, an address query or a delivery arrangement.",
    needed: ["Call the carrier for the hold reason and what will release it"],
    owner: "Carrier to give the reason, chased by our team",
  },
  {
    match: /(suite|apartment|street|unit|house) number|address[^.]*(missing|incorrect|insufficient|incomplete|invalid)|(incorrect|insufficient|incomplete|invalid) address/i,
    title: "Address problem", customs: false, severity: "high",
    why: "The delivery address is missing something or is incorrect.",
    needed: ["Get the full correct address from the customer", "Send it to the carrier with the tracking number"],
    owner: "Customer, chased by our team",
  },
  {
    match: /delivery attempt|premises closed|no response at consignee|(recipient|consignee|receiver)[^.]*(unavailable|not available)|unable to deliver/i,
    title: "Delivery attempt failed", customs: false, severity: "high",
    why: "The carrier tried to deliver but could not hand the parcel over.",
    needed: ["Confirm with the customer when someone can receive it", "Rebook the delivery with the carrier"],
    owner: "Customer and our team",
  },
  {
    match: /delayed|caused a delay|cancell?ation|mechanical failure|severe weather|missed (flight|connection)/i,
    title: "Carrier delay", customs: false, severity: "medium",
    why: "The carrier reports a transport delay. See its update below.",
    needed: ["Nothing to release it", "Tell the customer if the due date is at risk"],
    owner: "Carrier",
  },
];

export function isRoutineUpdate(text) {
  return [...RESOLVED, ...ROUTINE].some((r) => r.test(text || ""));
}

export function matchRule(text) {
  if (RESOLVED.some((r) => r.test(text || ""))) return null;
  const rule = RULES.find((r) => r.match.test(text || ""));
  if (!rule) return null;
  const { match, ...rest } = rule;
  return { ...rest, type: rule.title, reason: rule.why };
}

// Still in China, Hong Kong or India means export customs, not import customs.
export function isOriginLocation(location) {
  return /\b(china|hong kong|india)\b/i.test(location || "");
}

export function isInwardCustoms(issue, location) {
  if (!issue?.customs) return false;
  return Boolean(issue.inward) || !isOriginLocation(location);
}

export function whoToTag(issue, location, isIndia) {
  const ids = [...(isIndia ? PEOPLE.INDIA : PEOPLE.CHINA)];
  if (isInwardCustoms(issue, location)) ids.push(...PEOPLE.IMPORT_CUSTOMS);
  return ids.map((id) => `<@${id}>`).join(" ");
}

const esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export function buildAlert({ issue, poNumber, itemId, boardId, boardName, isIndia, updateText, location, company, dueDate, tracking, trackingNumber }) {
  const tags = whoToTag(issue, location, isIndia);
  const title = issue.title || String(issue.type || "Shipment issue").replace(/_/g, " ");
  const icon = issue.customs ? "🛃" : "⚠️";
  const stage = issue.customs ? (isInwardCustoms(issue, location) ? "Import customs" : "Export customs") : null;
  const needed = (issue.needed?.length ? issue.needed : ["Call the carrier for the reason and what they need"]).map((n) => `• ${esc(n)}`).join("\n");
  const url = (String(tracking || "").match(/https?:\/\/[^\s,]+/) || [])[0];
  const number = trackingNumber || "Open tracking";
  const track = url ? `<${esc(url)}|${esc(number)}>` : esc(trackingNumber || "Not on the board");

  const facts = [
    stage && `*Stage:* ${stage}`,
    `*Location:* ${esc(location)}`,
    `*Tracking:* ${track}`,
    company && `*Customer:* ${esc(company)}`,
    dueDate && `*Due to customer:* ${esc(dueDate)}`,
    issue.severity && `*Severity:* ${esc(issue.severity)}`,
  ].filter(Boolean).join("\n");

  return {
    text: `${tags} ${poNumber}: ${title}`,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: `${icon} ${tags}\n*<https://geomiq.monday.com/boards/${boardId}/pulses/${itemId}|${esc(poNumber)}>: ${esc(title)}* (${esc(boardName)})` } },
      { type: "section", text: { type: "mrkdwn", text: `*Why it's held:* ${esc(issue.why || issue.reason || "The carrier has not given a reason.")}\n*What's needed:*\n${needed}\n*Who needs to act:* ${esc(issue.owner || "Our team, with the carrier")}` } },
      { type: "section", text: { type: "mrkdwn", text: `${facts}\n*Carrier's update:* ${esc(updateText)}` } },
      { type: "divider" },
    ],
  };
}
