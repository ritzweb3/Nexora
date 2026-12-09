const express = require("express");
const db = require("../db");
const { id } = require("../utils/ids");
const { requireAuth } = require("../middleware/auth");
const { projectPublic } = require("./auth");

const router = express.Router();
router.use(requireAuth(["project"]));

router.get("/me", (req, res) => {
  const row = db.findProjectById(req.auth.id);
  if (!row) return res.status(404).json({ error: "Not found." });
  res.json(projectPublic(row));
});

/**
 * No budget field, no billing balance, no auto-debit — payment happens
 * off-platform, straight to the company wallet, and gets checked by a
 * human. This just records the campaign brief plus whether the owner
 * says they've sent the money yet.
 */
router.post("/campaigns", (req, res) => {
  const { title, description, projectAbout, socials = {}, creatorsNeeded, durationDays, amountSent, paymentSent } = req.body || {};
  const creatorsNeededNum = Number(creatorsNeeded);
  const durationDaysNum = Number(durationDays);
  if (!title || !description) return res.status(400).json({ error: "title and description are required." });
  if (typeof projectAbout !== "string" || !projectAbout.trim()) return res.status(400).json({ error: "Tell creators what your project is about." });
  if (!socials || typeof socials !== "object" || Array.isArray(socials)) return res.status(400).json({ error: "Provide social media handles as an object." });
  const projectSocials = {
    twitter: String(socials.twitter || "").trim(),
    tiktok: String(socials.tiktok || "").trim(),
    instagram: String(socials.instagram || "").trim(),
    youtube: String(socials.youtube || "").trim(),
  };
  if (!Object.values(projectSocials).some(Boolean)) return res.status(400).json({ error: "Add at least one project social media handle." });
  if (!Number.isInteger(creatorsNeededNum) || creatorsNeededNum <= 0) return res.status(400).json({ error: "creatorsNeeded must be a positive whole number." });
  if (!Number.isInteger(durationDaysNum) || durationDaysNum <= 0) return res.status(400).json({ error: "durationDays must be a positive whole number." });
  if (amountSent !== undefined && amountSent !== null && amountSent !== "" && (!Number.isFinite(Number(amountSent)) || Number(amountSent) < 0)) {
    return res.status(400).json({ error: "amountSent must be a non-negative number." });
  }

  const campaignId = id("cp");
  const row = db.insertCampaign({
    id: campaignId, projectId: req.auth.id, title, description,
    projectAbout: projectAbout.trim(), socials: projectSocials,
    creatorsNeeded: creatorsNeededNum, durationDays: durationDaysNum,
    amountSent: amountSent ? Number(amountSent) : null,
    paymentSent: !!paymentSent,
    createdAt: Date.now(),
  });
  res.status(201).json({ id: row.id });
});

router.get("/me/campaigns", (req, res) => {
  const rows = db.listCampaignsByProject(req.auth.id);
  res.json(rows.map((c) => ({ ...campaignSummary(c), assignedCount: db.countAssignmentsForCampaign(c.id) })));
});

/** The "I've sent the payment" checkbox, usable any time after creation —
 * not everyone will have sent the funds before filling out the form. */
router.post("/campaigns/:id/mark-payment-sent", (req, res) => {
  const c = db.findCampaignByIdAndProject(req.params.id, req.auth.id);
  if (!c) return res.status(404).json({ error: "Not found." });
  if (c.payment_sent) return res.status(409).json({ error: "Already marked as sent." });
  const { amountSent } = req.body || {};
  const parsedAmount = amountSent === undefined || amountSent === null || amountSent === "" ? c.amount_sent : Number(amountSent);
  if (!Number.isFinite(parsedAmount) || parsedAmount < 0) return res.status(400).json({ error: "amountSent must be a non-negative number." });
  const updated = db.markCampaignPaymentSent(c.id, parsedAmount);
  res.json({ ok: true, campaign: campaignSummary(updated) });
});

router.get("/campaigns/:id", (req, res) => {
  const c = db.findCampaignByIdAndProject(req.params.id, req.auth.id);
  if (!c) return res.status(404).json({ error: "Not found." });
  res.json({ ...campaignSummary(c), assignments: db.getCampaignAssignmentsView(c.id) });
});

function campaignSummary(c) {
  return {
    id: c.id, title: c.title, description: c.description,
    projectAbout: c.project_about || "",
    projectSocials: {
      twitter: c.social_twitter || "", tiktok: c.social_tiktok || "",
      instagram: c.social_instagram || "", youtube: c.social_youtube || "",
    },
    creatorsNeeded: c.creators_needed, durationDays: c.duration_days,
    amountSent: c.amount_sent, paymentSent: c.payment_sent, paymentVerified: c.payment_verified,
    verifiedAt: c.verified_at, createdAt: c.created_at, endsAt: db.campaignEndsAt(c),
  };
}

module.exports = { router, campaignSummary };
