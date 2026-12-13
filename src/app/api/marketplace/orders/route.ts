import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { connectToDatabase } from "@/lib/mongodb";
import { Order } from "@/models/Order";
import { User } from "@/models/User";
import { isValidUploadUrl } from "@/lib/s3";
import { generateUniqueReferralCode } from "@/lib/referral";
import { sendMail, marketplaceOrderEmail } from "@/lib/mail";
import {
  bearerToken,
  verifyUploadToken,
  generatePassword,
  platformLabel,
  MAX_MARKETPLACE_QTY,
} from "@/lib/marketplace";

// Step 2: create the order for a marketplace purchase. No login: the upload
// token from /api/marketplace/start identifies the customer and platform order.
// A customer account is created automatically (random password emailed) if the
// email is new; otherwise the order is added to their existing account.
export async function POST(request: Request) {
  const claim = await verifyUploadToken(bearerToken(request));
  if (!claim) {
    return NextResponse.json({ error: "Your session expired. Please start again." }, { status: 401 });
  }

  try {
    const body = await request.json();
    const images: string[] = Array.isArray(body.images) ? body.images.map(String) : [];
    const note = String(body.note ?? "").trim().slice(0, 1000);
    const quantity = images.length;

    if (quantity < 1) return bad("Please add at least one photo.");
    if (quantity > MAX_MARKETPLACE_QTY) return bad(`You can add up to ${MAX_MARKETPLACE_QTY} photos.`);
    if (!images.every(isValidUploadUrl)) return bad("One or more photos are invalid. Please upload them again.");

    await connectToDatabase();

    const key = { source: claim.platform, externalOrderId: claim.externalOrderId };
    const existing = await Order.findOne(key).select("_id images").lean<{ _id: unknown; images?: string[] }>();
    if (existing) {
      // Meesho: add these photos to the order that already exists (created by
      // the CRM's Meesho sync or an earlier upload). Other platforms: refuse.
      if (claim.platform !== "meesho") return bad("Photos for this order ID have already been submitted.", 409);
      const merged = await addPhotosToOrder(key, claim.name, images, note);
      if (!merged) {
        const left = Math.max(0, MAX_MARKETPLACE_QTY - (existing.images?.length ?? 0));
        return bad(
          left > 0
            ? `This order already has ${existing.images?.length ?? 0} photos. You can add ${left} more.`
            : `This order already has the maximum of ${MAX_MARKETPLACE_QTY} photos. Contact us on WhatsApp to change them.`,
          409
        );
      }
      return NextResponse.json({
        ok: true,
        orderId: String(merged._id),
        externalOrderId: claim.externalOrderId,
        merged: true,
        addedPhotos: images.length,
        totalPhotos: merged.images?.length ?? images.length,
        hasEmail: false,
        accountCreated: false,
        emailSent: false,
      });
    }

    // Meesho/Flipkart/Amazon: no email given, so no account. Otherwise find or
    // create the customer account.
    let user = claim.email ? await User.findOne({ email: claim.email }) : null;
    let password: string | undefined;
    if (!user && claim.email) {
      password = generatePassword();
      user = await User.create({
        name: claim.name,
        email: claim.email,
        phone: claim.phone || undefined,
        passwordHash: await bcrypt.hash(password, 12),
        referralCode: await generateUniqueReferralCode(),
      });
    }

    const platform = platformLabel(claim.platform);
    let order;
    try {
      order = await Order.create({
        user: user?._id ?? null,
        // Listed in the CRM's separate section, not with main-site orders.
        entry: "photo-link",
        customerName: claim.name,
        product: "Custom Photo Magnet",
        quantity,
        unitLabel: `${quantity} Magnet${quantity > 1 ? "s" : ""} · ${platform}`,
        subtotal: 0,
        gst: 0,
        total: 0,
        amount: 0,
        currency: "INR",
        paymentMethod: "marketplace",
        // Paid on the selling platform; nothing to collect here.
        paymentStatus: "paid",
        source: claim.platform,
        externalOrderId: claim.externalOrderId,
        images,
        photosSubmittedAt: new Date(),
        note: note || undefined,
      });
    } catch (e) {
      // Unique index on (source, externalOrderId): the order was created at the
      // same moment (parallel upload or the Meesho sync). Meesho: add to it.
      if ((e as { code?: number }).code === 11000) {
        if (claim.platform === "meesho") {
          const merged = await addPhotosToOrder(key, claim.name, images, note);
          if (merged) {
            return NextResponse.json({
              ok: true,
              orderId: String(merged._id),
              externalOrderId: claim.externalOrderId,
              merged: true,
              addedPhotos: images.length,
              totalPhotos: merged.images?.length ?? images.length,
              hasEmail: false,
              accountCreated: false,
              emailSent: false,
            });
          }
        }
        return bad("Photos for this order ID have already been submitted.", 409);
      }
      throw e;
    }

    let emailSent = false;
    if (claim.email) {
      const siteUrl = process.env.NEXT_PUBLIC_SITE_URL ?? "https://swarnamaala.in";
      const { subject, html } = marketplaceOrderEmail({
        name: claim.name,
        email: claim.email,
        platform,
        externalOrderId: claim.externalOrderId,
        quantity,
        password,
        siteUrl,
      });
      emailSent = (await sendMail({ to: claim.email, subject, html })).ok;
    }

    return NextResponse.json({
      ok: true,
      orderId: order._id.toString(),
      externalOrderId: claim.externalOrderId,
      hasEmail: Boolean(claim.email),
      accountCreated: Boolean(password),
      emailSent,
    });
  } catch (err) {
    console.error("marketplace order error", err);
    // Surface validation problems (e.g. a bad field) instead of a generic error.
    const e = err as { name?: string; errors?: Record<string, { message?: string }>; code?: number };
    if (e?.name === "ValidationError" && e.errors) {
      const msg = Object.values(e.errors).map((x) => x.message).filter(Boolean).join(" ");
      return bad(msg || "Some order details are invalid.", 400);
    }
    if (e?.code === 11000) return bad("This email or order ID is already in use.", 409);
    return bad("Could not save your order. Please try again.", 500);
  }
}

// Appends photos to an existing order in one atomic update, so two uploads at
// once can't lose photos or go over the limit. Quantity follows the photo
// count (one magnet per photo). Fills the customer name if the order has none
// (orders created by the Meesho sync don't), and appends the note.
// Returns the updated order, or null if the total would exceed the limit.
async function addPhotosToOrder(
  key: { source: string; externalOrderId: string },
  name: string,
  images: string[],
  note: string
) {
  const current = { $ifNull: ["$images", []] };
  const stamp = new Date().toLocaleString("en-IN", { timeZone: "Asia/Kolkata" });
  return Order.findOneAndUpdate(
    { ...key, $expr: { $lte: [{ $add: [{ $size: current }, images.length] }, MAX_MARKETPLACE_QTY] } },
    [
      { $set: { images: { $concatArrays: [current, images] } } },
      {
        $set: {
          quantity: { $size: "$images" },
          unitLabel: {
            $concat: [{ $toString: { $size: "$images" } }, { $cond: [{ $gt: [{ $size: "$images" }, 1] }, " Magnets", " Magnet"] }, " · Meesho"],
          },
          customerName: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ["$customerName", ""] } }, 0] }, "$customerName", name] },
          photosSubmittedAt: "$$NOW",
          ...(note
            ? {
                note: {
                  $cond: [
                    { $gt: [{ $strLenCP: { $ifNull: ["$note", ""] } }, 0] },
                    { $concat: ["$note", `\n\n[${stamp}] `, note] },
                    note,
                  ],
                },
              }
            : {}),
        },
      },
    ],
    { new: true }
  ).lean<{ _id: unknown; images?: string[] }>();
}

function bad(error: string, status = 400) {
  return NextResponse.json({ error }, { status });
}
