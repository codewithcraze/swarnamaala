import mongoose, { Schema, model, models, type InferSchemaType } from "mongoose";

const ShippingAddressSchema = new Schema(
  {
    fullName: { type: String, required: true, trim: true },
    phone: { type: String, required: true, trim: true },
    line1: { type: String, required: true, trim: true },
    line2: { type: String, trim: true },
    city: { type: String, required: true, trim: true },
    state: { type: String, required: true, trim: true },
    pincode: { type: String, required: true, trim: true },
  },
  { _id: false }
);

const OrderSchema = new Schema(
  {
    // Website orders always have a user. Meesho/Flipkart/Amazon orders start
    // without one; the admin can create a login for them from the CRM later.
    user: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: function (this: { source?: string }) {
        return !this.source || this.source === "website";
      },
      default: null,
      index: true,
    },
    // Name given on the photo page, for orders without an account.
    customerName: { type: String, trim: true },
    product: { type: String, required: true, default: "Custom Photo Magnet" },
    quantity: { type: Number, required: true, min: 1 },
    unitLabel: { type: String, required: true },

    // Pricing breakdown (all in INR).
    subtotal: { type: Number, required: true, min: 0 },
    gst: { type: Number, required: true, min: 0 },
    total: { type: Number, required: true, min: 0 },
    // Kept as an alias of total for backward compatibility.
    amount: { type: Number, required: true, min: 0 },
    currency: { type: String, required: true, default: "INR" },

    // Coupon applied at checkout (if any). total already reflects the discount.
    couponCode: { type: String, default: null, uppercase: true, trim: true },
    discount: { type: Number, default: 0, min: 0 },

    // Payment method chosen at checkout.
    // "online" -> paid via Razorpay; "cod" -> pay on delivery (+ codFee);
    // "marketplace" -> already paid on the selling platform (Meesho, Flipkart…).
    paymentMethod: { type: String, enum: ["online", "cod", "marketplace"], default: "online" },

    // Where the order came from. Marketplace orders also store the platform's
    // own order id so they can be matched up and never submitted twice.
    source: { type: String, default: "website", index: true },
    externalOrderId: { type: String, trim: true, uppercase: true },
    // Which CRM list the order belongs to. "photo-link" = sent through the
    // public send-photos page, "manual" = typed in from the CRM. Both are
    // listed in the CRM's separate section, not the main Orders list.
    entry: { type: String, index: true },
    // When the customer last sent photos through the send-photos page.
    photosSubmittedAt: Date,
    codFee: { type: Number, default: 0, min: 0 },

    images: {
      type: [String],
      required: true,
      validate: {
        validator: (arr: string[]) => Array.isArray(arr) && arr.length > 0,
        message: "At least one image is required.",
      },
    },
    note: { type: String, trim: true },
    // Required for website orders; marketplace orders ship via the platform.
    shippingAddress: {
      type: ShippingAddressSchema,
      required: function (this: { source?: string }) {
        return !this.source || this.source === "website";
      },
    },
    status: {
      type: String,
      enum: ["pending", "processing", "shipped", "delivered", "cancelled"],
      default: "pending",
    },
    paymentStatus: {
      type: String,
      enum: ["unpaid", "paid", "failed", "refunded"],
      default: "unpaid",
    },

    // Razorpay payment tracking
    razorpayOrderId: { type: String, index: true, sparse: true },
    razorpayPaymentId: { type: String, sparse: true },
    razorpaySignature: { type: String },
    paidAt: { type: Date },

    // Failed payment tracking
    paymentFailedAt: { type: Date },
    paymentFailureReason: { type: String },

    // Referral tracking: who referred the buyer, the reward they earn, and
    // whether it has been credited (credited once the order is delivered).
    referrer: { type: Schema.Types.ObjectId, ref: "User", default: null, index: true },
    referralReward: { type: Number, default: 0 },
    referralCredited: { type: Boolean, default: false },
  },
  { timestamps: true }
);

// One submission per platform order id (website orders have no externalOrderId).
OrderSchema.index(
  { source: 1, externalOrderId: 1 },
  { unique: true, partialFilterExpression: { externalOrderId: { $type: "string" } } }
);

export type OrderDoc = InferSchemaType<typeof OrderSchema> & {
  _id: mongoose.Types.ObjectId;
};

// In development, hot reload keeps the previously compiled model in memory, so
// schema changes (new fields/enums) would be ignored until a restart. Drop the
// cached model so the current schema is always used.
if (process.env.NODE_ENV !== "production" && models.Order) {
  mongoose.deleteModel("Order");
}

export const Order = models.Order || model("Order", OrderSchema);
