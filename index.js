import express from "express";
import dotenv from "dotenv";
import mondaySdk from "monday-sdk-js";
import { WebClient } from "@slack/web-api";
import nodemailer from "nodemailer";
import { buildAlert, isRoutineUpdate, matchRule } from "./alerts.js";

dotenv.config();

const {
  PORT = 3000,
  MONDAY_TOKEN,
  MONDAY_BOARD_ID,
  SLACK_BOT_TOKEN,
  SLACK_CHANNEL_ID,
  ANTHROPIC_API_KEY,
  DEBUG: DEBUG_RAW = "false",
  ALWAYS_ALERT: ALWAYS_ALERT_RAW = "false",
  HUBSPOT_API_KEY,
  HUBSPOT_BCC_ADDRESS,
  SMTP_HOST,
  SMTP_PORT = 465,
  SMTP_SECURE = "true",
  SMTP_USER,
  SMTP_PASS,
  EMAIL_FROM,
  EMAIL_FROM_NAME = "Geomiq Support",
} = process.env;

// Board configuration
const BOARDS = {
  MAIN: "162479257",
  CHINA: "9371034380", 
  INDIA: "9371038978"
};

// Board-specific column IDs for customer tracking
const TRACKING_COLUMN_IDS = {
  [BOARDS.MAIN]: "text_mkvcdqrw",
  [BOARDS.CHINA]: "text_mkvcdqrw", 
  [BOARDS.INDIA]: "text_mkvcce8m"
};

// Board-specific column IDs for duplicate tracking (tracking numbers only)
const DUP_TRACKING_COLUMN_IDS = {
  [BOARDS.CHINA]: "text_mkvyqp0a", // Only China board has this column
  [BOARDS.INDIA]: "text_mmabt4qj"
};

// Board-specific column IDs for location tracking
const LOCATION_COLUMN_IDS = {
  [BOARDS.MAIN]: "text5__1",        // Main board (already working)
  [BOARDS.CHINA]: "text_mkvc8tw8",  // China board - Updated
  [BOARDS.INDIA]: "text_mkvcg0xs"   // India board - Updated
};

// Function to get board name for logging
function getBoardName(boardId) {
  const boardIdStr = String(boardId);
  switch (boardIdStr) {
    case BOARDS.MAIN: return "Main Board";
    case BOARDS.CHINA: return "China Board";
    case BOARDS.INDIA: return "India Board";
    default: return `Board ${boardId}`;
  }
}

// Function to get the correct tracking column ID for a board
function getTrackingColumnId(boardId) {
  return TRACKING_COLUMN_IDS[String(boardId)] || "text_mkvcdqrw"; // fallback to main/china column ID
}

// Function to get the duplicate tracking column ID for a board (if it exists)
function getDuplicateTrackingColumnId(boardId) {
  return DUP_TRACKING_COLUMN_IDS[String(boardId)] || null;
}

// Function to get the correct location column ID for a board
function getLocationColumnId(boardId) {
  return LOCATION_COLUMN_IDS[String(boardId)] || "text5__1"; // fallback to current column ID
}

console.log("Environment variables loaded:");
console.log("- MONDAY_TOKEN:", MONDAY_TOKEN ? `Present (${MONDAY_TOKEN.substring(0, 20)}...)` : "❌ Missing");
console.log("- MONDAY_BOARD_ID:", MONDAY_BOARD_ID);
console.log("- SLACK_BOT_TOKEN:", SLACK_BOT_TOKEN ? "Present" : "❌ Missing");
console.log("- SLACK_CHANNEL_ID:", SLACK_CHANNEL_ID);

console.log("SMTP config:", {
  host: SMTP_HOST,
  port: SMTP_PORT,
  secure: SMTP_SECURE,
  user: SMTP_USER,
  from: EMAIL_FROM,
});

const DEBUG = (DEBUG_RAW || "false").toLowerCase() === "true";
const ALWAYS_ALERT = (ALWAYS_ALERT_RAW || "false").toLowerCase() === "true";

if (!MONDAY_TOKEN || !MONDAY_BOARD_ID || !SLACK_BOT_TOKEN || !SLACK_CHANNEL_ID) {
  console.error("Missing required environment variables");
  process.exit(1);
}

const app = express();
app.use(express.json({ type: "*/*" }));

const monday = mondaySdk();
monday.setToken(MONDAY_TOKEN);
monday.setApiVersion("2026-10");

// Test Monday.com connection on startup
async function testMondayConnection() {
  try {
    const query = `query { me { name email } }`;
    const response = await monday.api(query);
    
    if (response.errors) {
      console.error("❌ Monday.com authentication failed:", response.errors);
    } else {
      console.log("✅ Monday.com authenticated as:", response.data.me.name);
    }
  } catch (error) {
    console.error("❌ Monday.com connection error:", error.message);
  }
}

// Test connection after a delay to ensure everything is initialized
setTimeout(testMondayConnection, 2000);

// Check the Slack login on startup, without posting anything
async function testSlackConnection() {
  try {
    const auth = await slack.auth.test();
    console.log("✅ Slack authenticated as:", auth.user);
  } catch (error) {
    console.error("❌ Slack connection failed:", error.data?.error || error.message);
  }
}
setTimeout(testSlackConnection, 2500);

// Check the Claude API key on startup. Looking up a model uses no tokens.
async function testClaudeConnection() {
  if (!ANTHROPIC_API_KEY) {
    console.log("⚠️ ANTHROPIC_API_KEY not set - unusual updates will use keyword checks only");
    return;
  }
  try {
    const response = await fetch(`https://api.anthropic.com/v1/models/${CLAUDE_MODEL}`, {
      headers: { "x-api-key": ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      signal: AbortSignal.timeout(20000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    console.log("✅ Claude connected:", CLAUDE_MODEL);
  } catch (error) {
    console.error("❌ Claude connection failed:", error.message);
  }
}
setTimeout(testClaudeConnection, 3000);

const slack = new WebClient(SLACK_BOT_TOKEN);
const CLAUDE_MODEL = "claude-haiku-5-5";

const ambiguousStatusHistory = new Map();

const AMBIGUOUS_STATUSES = {
  "clearance event": { hours: 18 },
  "customs clearance": { hours: 18 },
  "processing": { hours: 24 },
  "import scan": { hours: 24 },
  "arrival scan": { hours: 24 },
  "departure scan": { hours: 48 },
  "on hold": { hours: 6 },
  "exception": { hours: 12 },
  "clearance processing": { hours: 18 },
  "in transit": { hours: 72 }, // 3 days for in transit
  "shipment information received": { hours: 48 },
  "electronic information received": { hours: 24 },
};

const CUSTOMER_NOTIFICATION_PATTERNS = {
  premisesClosed: /(consignee premises closed|premises closed|office closed|business closed)/i,
  consigneeUnavailable: /(consignee (unavailable|not available)|recipient unavailable|no one (available|home)|customer not available|no answer|no response( at consignee address)?|not answering)/i,
  refusedDelivery: /(refused delivery|delivery refused|consignee refused)/i,
  incorrectAddress: /(address incorrect|incorrect address|address insufficient|invalid address)/i,
};

function getCustomerAction(reason) {
  const actions = {
    premisesClosed: "Please arrange to be available during business hours or provide alternative delivery instructions.",
    consigneeUnavailable: "Please ensure someone is available to receive the package or arrange alternative delivery.",
    refusedDelivery: "Please contact the carrier if you wish to arrange redelivery.",
    incorrectAddress: "Please verify and provide the correct delivery address.",
    deliveryAttempt: "Please arrange to be available or provide alternative delivery instructions.",
  };
  return actions[reason] || "Please contact the carrier to resolve this delivery issue.";
}

function shouldNotifyCustomer(updateText) {
  const text = (updateText || "").toLowerCase();
  for (const [reason, pattern] of Object.entries(CUSTOMER_NOTIFICATION_PATTERNS)) {
    if (pattern.test(text)) {
      return { shouldNotify: true, reason, actionRequired: getCustomerAction(reason) };
    }
  }
  if (text.includes("delivery attempted")) {
    return {
      shouldNotify: true,
      reason: "deliveryAttempt",
      actionRequired: getCustomerAction("deliveryAttempt"),
    };
  }
  return { shouldNotify: false };
}

function detectCarrier(updateText) {
  const text = (updateText || "").toLowerCase();
  if (text.includes("ups")) return "UPS";
  if (text.includes("dhl")) return "DHL";
  if (text.includes("fedex")) return "FedEx";
  return "unknown";
}

// Main board items have no board-specific team, so fall back to the carrier (UPS ships from India).
function isIndiaShipment(boardId, carrier) {
  const id = String(boardId);
  if (id === BOARDS.INDIA) return true;
  if (id === BOARDS.CHINA) return false;
  return carrier === "UPS";
}

function extractTrackingNumber(text) {
  if (!text) return null;
  
  // Check if it's a URL
  if (text.includes('http')) {
    // DHL tracking URL patterns
    const dhlMatch = text.match(/tracking-id=([A-Z0-9]+)/i);
    if (dhlMatch) return dhlMatch[1];
    
    // UPS tracking URL patterns
    const upsMatch = text.match(/tracknums?=([A-Z0-9]+)/i) || 
                     text.match(/TrackingNumber=([A-Z0-9]+)/i);
    if (upsMatch) return upsMatch[1];
    
    // FedEx tracking URL patterns
    const fedexMatch = text.match(/tracknumber=([A-Z0-9]+)/i) || 
                       text.match(/trknbr=([A-Z0-9]+)/i);
    if (fedexMatch) return fedexMatch[1];
    
    // Generic tracking number extraction from URL parameters
    const genericMatch = text.match(/(?:tracking|track|trk)(?:_?(?:id|num|number))?\=([A-Z0-9]+)/i);
    if (genericMatch) return genericMatch[1];
  }
  
  // If it's already just a tracking number (alphanumeric, 8-20 chars)
  if (/^[A-Z0-9]{8,20}$/i.test(text.trim())) {
    return text.trim().toUpperCase();
  }
  
  return null;
}

async function updateTrackingColumn(itemId, trackingNumber, boardId = MONDAY_BOARD_ID) {
  try {
    const trackingColumnId = getTrackingColumnId(boardId);
    
    const mutation = `
      mutation($itemId: ID!, $boardId: ID!, $columnId: String!, $value: String!) {
        change_simple_column_value(
          item_id: $itemId,
          board_id: $boardId,
          column_id: $columnId,
          value: $value
        ) {
          id
        }
      }
    `;
    
    console.log(`🔄 Attempting to update item ${itemId} with tracking: ${trackingNumber}`);
    console.log(`📋 Board: ${getBoardName(boardId)} (${boardId})`);
    console.log(`📝 Column ID: ${trackingColumnId}`);
    
    const response = await monday.api(mutation, {
      variables: {
        itemId: String(itemId),
        boardId: String(boardId),
        columnId: trackingColumnId,
        value: trackingNumber
      }
    });
    
    console.log(`📊 Monday.com API response:`, JSON.stringify(response, null, 2));
    
    if (response.errors) {
      console.error(`❌ Monday.com API errors:`, response.errors);
    } else {
      console.log(`✅ Updated tracking for item ${itemId} on ${getBoardName(boardId)}: ${trackingNumber}`);
    }
    
  } catch (error) {
    console.error(`❌ Failed to update tracking for item ${itemId}:`, error);
    console.error(`❌ Error details:`, error.message);
    console.error(`❌ Stack trace:`, error.stack);
  }
}

// Updated function to update the duplicate tracking column with just the tracking number
async function updateDuplicateTrackingColumn(itemId, trackingNumber, boardId = MONDAY_BOARD_ID) {
  try {
    const duplicateColumnId = getDuplicateTrackingColumnId(boardId);
    
    if (!duplicateColumnId) {
      console.log(`⚠️ No duplicate tracking column configured for ${getBoardName(boardId)} - skipping duplicate update`);
      return;
    }
    
    const mutation = `
      mutation($itemId: ID!, $boardId: ID!, $columnId: String!, $value: String!) {
        change_simple_column_value(
          item_id: $itemId,
          board_id: $boardId,
          column_id: $columnId,
          value: $value
        ) {
          id
        }
      }
    `;
    
    console.log(`🔄 Updating duplicate tracking column for item ${itemId} with tracking: ${trackingNumber}`);
    console.log(`📋 Board: ${getBoardName(boardId)} (${boardId})`);
    console.log(`📝 Duplicate Column ID: ${duplicateColumnId}`);
    
    const response = await monday.api(mutation, {
      variables: {
        itemId: String(itemId),
        boardId: String(boardId),
        columnId: duplicateColumnId,
        value: trackingNumber
      }
    });
    
    console.log(`📊 Monday.com API response for duplicate tracking:`, JSON.stringify(response, null, 2));
    
    if (response.errors) {
      console.error(`❌ Monday.com API errors for duplicate tracking:`, response.errors);
    } else {
      console.log(`✅ Updated duplicate tracking for item ${itemId} on ${getBoardName(boardId)}: ${trackingNumber}`);
    }
    
  } catch (error) {
    console.error(`❌ Failed to update duplicate tracking for item ${itemId}:`, error);
    console.error(`❌ Error details:`, error.message);
    console.error(`❌ Stack trace:`, error.stack);
  }
}

async function findItemByName(itemName) {
  try {
    const query = `query($boardId: ID!) {
      boards(ids: [$boardId]) {
        items_page {
          items {
            id
            name
            column_values { id text }
          }
        }
      }
    }`;
    
    const response = await monday.api(query, { variables: { boardId: String(MONDAY_BOARD_ID) } });
    
    if (response.errors) {
      console.error("Error finding items:", response.errors);
      return null;
    }
    
    const items = response.data.boards[0]?.items_page?.items || [];
    const foundItem = items.find(item => item.name === itemName);
    
    if (foundItem) {
      console.log(`🔍 Found item by name: ${foundItem.name} -> ID: ${foundItem.id}`);
      return foundItem;
    }
    
    console.log(`❌ Item "${itemName}" not found in board`);
    return null;
    
  } catch (error) {
    console.error("Error searching for item by name:", error);
    return null;
  }
}

async function getItemDetails(itemId) {
  const query = `query($itemIds: [ID!]) {
    items(ids: $itemIds) {
      id
      name
      column_values { id text }
    }
  }`;
  const response = await monday.api(query, { variables: { itemIds: [String(itemId)] } });
  const item = response?.data?.items?.[0];
  if (!item) return null;
  const columnMap = {};
  item.column_values.forEach((col) => {
    columnMap[col.id] = col.text || "";
  });
  return { id: item.id, name: item.name, columnMap, poNumber: item.name };
}

// Updated function to get location from columns using board-specific column ID
function getLocationFromColumns(columnMap, boardId = MONDAY_BOARD_ID) {
  const locationColumnId = getLocationColumnId(boardId);
  console.log(`🗺️ Looking for location in column ${locationColumnId} for board ${getBoardName(boardId)}`);
  const location = columnMap[locationColumnId] || "Unknown Location";
  console.log(`📍 Found location: ${location}`);
  return location;
}

function getNameAndCompanyFromMonday(itemDetails) {
  const name = (itemDetails.columnMap["text1"] || "").trim();
  const company = (itemDetails.columnMap["text3"] || "").trim();
  return { name, company };
}

// -------- Email (SMTP) --------
// ✅ Updated to include part number & customer tracking
async function sendCustomerNotificationSMTP(toEmail, toName, poNumber, deliveryIssue, location, updateText, itemDetails) {
  const transporter = nodemailer.createTransporter({
    host: SMTP_HOST,
    port: Number(SMTP_PORT),
    secure: (SMTP_SECURE || "false").toLowerCase() === "true",
    auth: { user: SMTP_USER, pass: SMTP_PASS },
  });

  const partNumber = itemDetails?.columnMap?.["text0"] || "N/A";
  // Use the correct tracking column ID based on the board
  const boardId = itemDetails?.boardId || MONDAY_BOARD_ID;
  const trackingColumnId = getTrackingColumnId(boardId);
  const customerTracking = itemDetails?.columnMap?.[trackingColumnId] || "N/A";

  const mail = await transporter.sendMail({
    from: { name: EMAIL_FROM_NAME, address: EMAIL_FROM },
    to: { name: toName, address: toEmail },
    replyTo: "support@geomiq.com",
    bcc: HUBSPOT_BCC_ADDRESS || undefined,
    subject: `Delivery Update Required`,
    text: `Dear ${toName},

We attempted to deliver your parts, but the delivery was unsuccessful.

Carrier Update: ${updateText}
Part Number: ${partNumber}
Customer Tracking: ${customerTracking}
Current Location: ${location}
Action Required: ${deliveryIssue.actionRequired}

Please contact your carrier to arrange redelivery or provide alternative delivery instructions.

Best regards,
Geomiq Support`,
  });

  console.log("SMTP message sent:", mail.messageId);
}

function createSlackMessage(issue, itemDetails, updateText, location, boardId) {
  const columns = itemDetails.columnMap;
  const tracking = columns[getTrackingColumnId(boardId)] || "";
  const duplicateColumnId = getDuplicateTrackingColumnId(boardId);
  return buildAlert({
    issue,
    poNumber: itemDetails.poNumber,
    itemId: itemDetails.id,
    boardId,
    boardName: getBoardName(boardId),
    isIndia: isIndiaShipment(boardId, detectCarrier(updateText)),
    updateText,
    location,
    company: columns["text3"],
    dueDate: columns["due_date"],
    tracking,
    trackingNumber: (duplicateColumnId && columns[duplicateColumnId]) || extractTrackingNumber(tracking),
  });
}

function checkAmbiguousStatus(itemId, updateText) {
  if (isRoutineUpdate(updateText)) {
    ambiguousStatusHistory.delete(itemId);
    return null;
  }
  const now = Date.now();
  const lowerText = (updateText || "").toLowerCase();
  let ambiguousStatus = null;
  let timeoutHours = 0;
  for (const [status, config] of Object.entries(AMBIGUOUS_STATUSES)) {
    if (lowerText.includes(status)) {
      ambiguousStatus = status;
      timeoutHours = config.hours;
      break;
    }
  }
  if (!ambiguousStatus) {
    ambiguousStatusHistory.delete(itemId);
    return null;
  }
  const timeoutMs = timeoutHours * 60 * 60 * 1000;
  if (!ambiguousStatusHistory.has(itemId)) {
    ambiguousStatusHistory.set(itemId, { status: ambiguousStatus, updateText, firstSeenAt: now, timeoutHours });
    return null;
  }
  const history = ambiguousStatusHistory.get(itemId);
  if (!lowerText.includes(history.status)) {
    ambiguousStatusHistory.delete(itemId);
    return null;
  }
  const timeSinceFirstSeen = now - history.firstSeenAt;
  if (timeSinceFirstSeen >= timeoutMs) {
    ambiguousStatusHistory.delete(itemId);
    return {
      type: `experiencing delayed customs processing`,
      severity: "high",
      reason: `Status "${ambiguousStatus}" has persisted for ${Math.round(timeSinceFirstSeen / (1000 * 60 * 60))} hours`,
      isAmbiguousTimeout: true,
      hoursStuck: Math.round(timeSinceFirstSeen / (1000 * 60 * 60)),
      originalStatus: ambiguousStatus,
    };
  }
  return null;
}

async function askClaude(prompt) {
  const response = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": ANTHROPIC_API_KEY,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 1024,
      messages: [{ role: "user", content: prompt }],
    }),
    signal: AbortSignal.timeout(20000),
  });
  const data = await response.json();
  if (!response.ok) throw new Error(`${response.status} ${data.error?.message || "request failed"}`);
  return data.content.filter((block) => block.type === "text").map((block) => block.text).join("");
}

async function analyzeIssueWithClaude(updateText, carrier, location) {
  if (!ANTHROPIC_API_KEY) {
    console.log("⚠️ ANTHROPIC_API_KEY not set, using basic analysis");
    return await analyzeIssueBasic(updateText);
  }

  try {
    const prompt = `Analyze this shipping/logistics update and determine if it indicates a problem that requires human attention.

UPDATE: "${updateText}"
CARRIER: ${carrier}
LOCATION: ${location || "Unknown"}

Respond with JSON only:
{
  "hasIssue": boolean,
  "issueType": "customs_hold" | "delivery_failure" | "exception" | "delay" | "damage" | "lost" | "address_issue" | "none",
  "severity": "low" | "medium" | "high",
  "title": "short plain title, max 6 words",
  "reason": "why it is held or delayed, one plain sentence",
  "needed": ["up to 3 short steps that would release it"],
  "owner": "who has to act",
  "isCustoms": boolean,
  "requiresAction": boolean
}

Use only what the update says. If it gives no reason, set "reason" to "The carrier has not given a reason." and make the first step in "needed" to call the carrier for it. Never guess a cause.

Consider these as NORMAL (NOT issues):
- "shipment information received/sent"
- "electronic information received"
- "label created"
- "package received"
- "origin scan", "departure scan", "arrival scan"
- "in transit", "out for delivery"
- "departed facility"
- "delivered" (unless delivery attempted)

Consider these as ISSUES requiring action:
- Customs holds, clearance problems, document requirements
- Failed delivery attempts, recipient issues, address problems  
- Exceptions, holds, delays, damage, lost packages
- Anything requiring customer or logistics team action

Normal tracking updates are NOT issues.`;

    const text = await askClaude(prompt);

    // Try to parse JSON response
    try {
      const analysis = JSON.parse(text.slice(text.indexOf("{"), text.lastIndexOf("}") + 1));
      
      if (analysis.hasIssue && analysis.requiresAction) {
        return {
          type: String(analysis.issueType || "issue").replace(/_/g, " "),
          title: analysis.title,
          why: analysis.reason,
          needed: Array.isArray(analysis.needed) ? analysis.needed.slice(0, 3) : [],
          owner: analysis.owner,
          customs: Boolean(analysis.isCustoms) || analysis.issueType === "customs_hold",
          severity: analysis.severity,
          reason: analysis.reason,
          carrier,
          route: carrier === "UPS" ? "India-UK" : "China-UK",
          aiAnalysis: true
        };
      }
      
      console.log(`🤖 Claude: No issue detected - ${analysis.reason}`);
      return null;
      
    } catch (parseError) {
      console.error("Failed to parse Claude response:", text);
      return await analyzeIssueBasic(updateText);
    }
    
  } catch (error) {
    console.error("Claude API error:", error.message);
    return await analyzeIssueBasic(updateText);
  }
}

async function analyzeIssueBasic(updateText) {
  const text = (updateText || "").toLowerCase();
  const carrier = detectCarrier(updateText);
  
  // Skip normal delivery completion
  if (text.includes("delivered") && !text.includes("delivery attempted")) return null;
  
  // Skip normal shipment information updates
  if (text.includes("shipment information received") || 
      text.includes("shipment information sent") ||
      text.includes("electronic information received") ||
      text.includes("label created") ||
      text.includes("package received") ||
      text.includes("origin scan") ||
      text.includes("departed facility") ||
      text.includes("arrival scan") ||
      text.includes("in transit")) return null;
  
  // Immediate high-priority issues
  if (text.includes("held by customs") || text.includes("document required") || 
      text.includes("clearance required") || text.includes("customs examination")) {
    return { 
      type: "held in customs", 
      severity: "high", 
      reason: "Customs issue detected", 
      carrier, 
      route: carrier === "UPS" ? "India-UK" : "China-UK" 
    };
  }
  
  // Delivery failures
  if (text.includes("delivery attempted") || text.includes("recipient unavailable") || 
      text.includes("premises closed") || text.includes("address insufficient") ||
      text.includes("delivery exception") || text.includes("unable to deliver")) {
    return { 
      type: "experiencing delivery failure", 
      severity: "high", 
      reason: "Failed delivery attempt detected", 
      carrier, 
      route: carrier === "UPS" ? "India-UK" : "China-UK" 
    };
  }
  
  // Exceptions and holds
  if (text.includes("exception") || text.includes("on hold") || 
      text.includes("delayed") || text.includes("missent") ||
      text.includes("damaged") || text.includes("lost")) {
    return { 
      type: "experiencing shipping exception", 
      severity: "medium", 
      reason: "Shipping exception detected", 
      carrier, 
      route: carrier === "UPS" ? "India-UK" : "China-UK" 
    };
  }
  
  // Weather or facility issues
  if (text.includes("weather") || text.includes("natural disaster") || 
      text.includes("facility issue") || text.includes("mechanical failure")) {
    return { 
      type: "delayed due to external factors", 
      severity: "medium", 
      reason: "External delay factors detected", 
      carrier, 
      route: carrier === "UPS" ? "India-UK" : "China-UK" 
    };
  }
  
  return null;
}

// Update the main analyzeIssue function
async function analyzeIssue(updateText, location = null) {
  const issue = matchRule(updateText);
  if (issue) return { ...issue, carrier: detectCarrier(updateText) };
  if (isRoutineUpdate(updateText)) return null;
  return await analyzeIssueWithClaude(updateText, detectCarrier(updateText), location);
}

app.post("/monday-webhook", async (req, res) => {
  try {
    if (req.body?.challenge) return res.json({ challenge: req.body.challenge });
    
    const event = req.body?.event;
    if (!event) return res.status(200).end();
    
    const updateText = event.value?.value;
    const itemId = event.pulseId;
    const columnId = event.columnId; // This tells us which column was updated
    
    // Enhanced debugging - log the entire request body
    console.log("=== WEBHOOK DEBUG START ===");
    console.log("Full request body:", JSON.stringify(req.body, null, 2));
    console.log("Event object:", JSON.stringify(event, null, 2));
    console.log("Update text:", updateText);
    console.log("Item ID:", itemId);
    console.log("Column ID:", columnId);
    console.log("Board ID:", event.boardId);
    console.log("=== WEBHOOK DEBUG END ===");
    
    if (!updateText) {
      console.log("❌ No update text provided, ending");
      return res.status(200).end();
    }
    
    console.log("Processing:", event.pulseName, "->", updateText);
    console.log("Column ID:", columnId);
    console.log("Pulse ID:", itemId);
    console.log("Board ID from webhook:", event.boardId, `(${getBoardName(event.boardId)})`);
    console.log("Expected tracking column ID for this board:", getTrackingColumnId(event.boardId));
    console.log("Expected duplicate column ID for this board:", getDuplicateTrackingColumnId(event.boardId) || "Not configured");
    
    // Validate that this is one of our expected boards
    const boardId = String(event.boardId);
    const validBoards = Object.values(BOARDS);
    if (!validBoards.includes(boardId)) {
      console.log(`⚠️  Webhook from unexpected board ${boardId}, skipping`);
      return res.status(200).end();
    }

    // Check if this update is from a Customer Tracking column
    const trackingColumnId = getTrackingColumnId(event.boardId);
    const isTrackingColumn = columnId === trackingColumnId;
    
    console.log(`🔍 Is this from tracking column? ${isTrackingColumn} (expected: ${trackingColumnId}, actual: ${columnId})`);
    
    // Extract tracking numbers from URLs (only from Customer Tracking columns)
    if (isTrackingColumn) {
      console.log("🎯 Processing tracking column update");
      const trackingNumber = extractTrackingNumber(updateText);
      console.log("🔍 Extracted tracking number:", trackingNumber);
      console.log("🔍 Original text:", updateText);
      console.log("🔍 Are they different?", trackingNumber !== updateText.trim());
      
      if (trackingNumber && (trackingNumber !== updateText.trim() || getDuplicateTrackingColumnId(event.boardId))) {
        console.log(`🔍 Extracted tracking number: ${trackingNumber} from URL in Customer Tracking column`);
        console.log(`📍 Original URL will remain in Customer Tracking column: ${trackingColumnId}`);
        console.log(`📍 Tracking number will be added to Duplicate Tracking column`);
        
        // Check if this board has a duplicate tracking column
        const duplicateColumnId = getDuplicateTrackingColumnId(event.boardId);
        if (duplicateColumnId) {
          console.log(`📍 Updating duplicate tracking column: ${duplicateColumnId}`);
          // Update the duplicate tracking column with just the tracking number
          await updateDuplicateTrackingColumn(itemId, trackingNumber, event.boardId);
        } else {
          console.log(`⚠️ Board ${getBoardName(event.boardId)} doesn't have duplicate tracking column configured`);
        }
        
        return res.status(200).end();
      } else {
        console.log("❌ No tracking number extracted or same as original text");
      }
    } else {
      console.log("❌ Not from tracking column, continuing with normal processing");
    }

    // TrackMy writes the location just after the update text, so give it a moment.
    await new Promise((resolve) => setTimeout(resolve, 3000));
    const itemDetails = await getItemDetails(itemId);
    if (!itemDetails) return res.status(200).end();

    const ambiguousIssue = checkAmbiguousStatus(itemId, updateText);
    if (ambiguousIssue) {
      const location = getLocationFromColumns(itemDetails.columnMap, event.boardId);
      const slackMessage = createSlackMessage(ambiguousIssue, itemDetails, updateText, location, event.boardId);
      try {
        await slack.chat.postMessage({ channel: SLACK_CHANNEL_ID, ...slackMessage });
      } catch (error) {
        console.error("❌ Slack alert failed:", error.data?.error || error.message);
      }
      return res.status(200).end();
    }

    const issue = await analyzeIssue(updateText, getLocationFromColumns(itemDetails.columnMap, event.boardId));
    if (issue) {
      const location = getLocationFromColumns(itemDetails.columnMap, event.boardId);
      const notify = shouldNotifyCustomer(updateText);
      if (notify.shouldNotify) {
        const { name, company } = getNameAndCompanyFromMonday(itemDetails);
        if (!company) {
          console.log("Company (text3) not set in Monday - cannot notify");
        } else {
          const contacts = []; // Use HubSpot API if needed
          if (contacts?.length) {
            const contact = contacts[0];
            await sendCustomerNotificationSMTP(
              contact.email,
              `${contact.firstName} ${contact.lastName}`.trim(),
              itemDetails.poNumber,
              notify,
              location,
              updateText,
              itemDetails
            );
            console.log("Customer notification sent to", contact.email);
          }
        }
      }
      const slackMessage = createSlackMessage(issue, itemDetails, updateText, location, event.boardId);
      await slack.chat.postMessage({ channel: SLACK_CHANNEL_ID, ...slackMessage });
      console.log("Alert sent successfully" + (issue.aiAnalysis ? " (AI-detected)" : " (rule-based)"));
    }
    res.status(200).end();
  } catch (e) {
    console.error("Webhook error:", e);
    res.status(200).end();
  }
});

app.get("/test-monday-auth", async (req, res) => {
  try {
    // Test Monday.com authentication with a simple query
    const query = `query { me { name email } }`;
    const response = await monday.api(query);
    
    if (response.errors) {
      res.status(401).json({
        success: false,
        error: "Monday.com authentication failed",
        details: response.errors
      });
    } else {
      res.json({
        success: true,
        message: "Monday.com authentication successful",
        user: response.data.me
      });
    }
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get("/test-update/:itemId/:trackingNumber", async (req, res) => {
  try {
    const { itemId, trackingNumber } = req.params;
    
    console.log(`🧪 Test update: Item ${itemId}, Tracking: ${trackingNumber}`);
    
    await updateTrackingColumn(itemId, trackingNumber);
    
    res.json({
      success: true,
      message: `Attempted to update item ${itemId} with tracking ${trackingNumber}`,
      itemId,
      trackingNumber
    });
    
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get("/test-extract/:text", async (req, res) => {
  try {
    const text = decodeURIComponent(req.params.text);
    console.log(`🧪 Testing extraction on: "${text}"`);
    
    const trackingNumber = extractTrackingNumber(text);
    
    res.json({
      success: true,
      originalText: text,
      extractedNumber: trackingNumber,
      isDifferent: trackingNumber !== text.trim(),
      willTriggerUpdate: !!(trackingNumber && trackingNumber !== text.trim())
    });
    
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get("/test-dup-update/:itemId/:trackingNumber", async (req, res) => {
  try {
    const { itemId, trackingNumber } = req.params;
    
    console.log(`🧪 Test duplicate tracking update: Item ${itemId}, Tracking: ${trackingNumber}`);
    
    await updateDuplicateTrackingColumn(itemId, trackingNumber);
    
    res.json({
      success: true,
      message: `Attempted to update duplicate tracking for item ${itemId} with tracking ${trackingNumber}`,
      itemId,
      trackingNumber,
      columnId: getDuplicateTrackingColumnId(MONDAY_BOARD_ID),
      boardSupported: !!getDuplicateTrackingColumnId(MONDAY_BOARD_ID)
    });
    
  } catch (error) {
    res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

app.get("/debug-columns/:itemId", async (req, res) => {
  try {
    const itemId = req.params.itemId;
    const itemDetails = await getItemDetails(itemId);
    
    if (!itemDetails) {
      return res.status(404).send("Item not found");
    }
    
    // Show all columns and their IDs
    const columnInfo = itemDetails.columnMap;
    
    res.json({
      itemId,
      itemName: itemDetails.name,
      columns: columnInfo,
      note: "Look for the 'Customer tracking' column to find the correct column ID"
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Debug endpoint to help find location column IDs
app.get("/debug-location/:itemId", async (req, res) => {
  try {
    const itemId = req.params.itemId;
    const itemDetails = await getItemDetails(itemId);
    
    if (!itemDetails) {
      return res.status(404).send("Item not found");
    }
    
    // Show all columns and highlight potential location columns
    const columnInfo = itemDetails.columnMap;
    const potentialLocationColumns = {};
    
    // Look for columns that might contain location data
    Object.keys(columnInfo).forEach(columnId => {
      const value = columnInfo[columnId];
      if (value && (
        value.toLowerCase().includes('location') ||
        value.toLowerCase().includes('city') ||
        value.toLowerCase().includes('country') ||
        value.includes('-') && value.length > 5 // Might be location format like "LONDON-UK"
      )) {
        potentialLocationColumns[columnId] = value;
      }
    });
    
    res.json({
      itemId,
      itemName: itemDetails.name,
      currentLocationColumnUsed: "text5__1",
      currentLocationValue: columnInfo["text5__1"] || "Not found",
      potentialLocationColumns,
      allColumns: columnInfo,
      note: "Check 'potentialLocationColumns' for the correct location column ID"
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

app.get("/test", (req, res) => {
  res.send("Logistics watcher is running! " + new Date().toISOString());
});

app.get("/smtp-verify", async (req, res) => {
  try {
    const transporter = nodemailer.createTransporter({
      host: process.env.SMTP_HOST,
      port: Number(process.env.SMTP_PORT),
      secure: (process.env.SMTP_SECURE || "false").toLowerCase() === "true",
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
    await transporter.verify();
    res.send("✅ SMTP connection OK (Gmail reachable)");
  } catch (e) {
    res.status(500).send("❌ SMTP verify failed: " + e.message);
  }
});

app.listen(PORT, () => {
  console.log(`Watcher listening on ${PORT}`);
});
