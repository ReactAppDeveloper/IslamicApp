const Stripe = require("stripe");

const stripe = Stripe(process.env.STRIPE_SECRET_KEY, {
  apiVersion: "2025-08-27.basil",
});

const User = require("../models/User");
const sendEmail = require("../utils/sendEmail");

const PRICE_IDS = {
  monthly: process.env.PRICE_MONTHLY_ID,
  yearly: process.env.PRICE_YEARLY_ID,
};

const getStripeId = (value) => {
  if (!value) return null;
  return typeof value === "string" ? value : value.id;
};

const escapeHtml = (value = "") =>
  String(value).replace(/[&<>"']/g, (char) => {
    const entities = {
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      '"': "&quot;",
      "'": "&#39;",
    };
    return entities[char];
  });

const isLifetimeMember = (user) =>
  user &&
  user.isSubscriber === true &&
  user.planType === "lifetime" &&
  user.subscriptionStatus === "active";

const isActiveRecurringMember = (user) =>
  user &&
  user.isSubscriber === true &&
  ["monthly", "yearly"].includes(user.planType) &&
  user.subscriptionStatus === "active" &&
  user.currentPeriodEnd &&
  new Date(user.currentPeriodEnd).getTime() > Date.now();


// =====================================================
// CREATE MOBILE SUBSCRIPTION - MONTHLY / YEARLY
// =====================================================

exports.createMobileSubscription = async (req, res) => {
  try {
    const { email, plan } = req.body;

    if (!email || !plan || !PRICE_IDS[plan]) {
      return res.status(400).json({
        success: false,
        message: "Valid email and plan are required",
      });
    }

    const user = await User.findOne({
      email: email.toLowerCase().trim(),
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    if (!user.verified) {
      return res.status(403).json({
        success: false,
        message: "Email not verified",
      });
    }

    if (isLifetimeMember(user)) {
      return res.status(400).json({
        success: false,
        message: "You already have Lifetime Premium Membership",
      });
    }

    if (isActiveRecurringMember(user)) {
      return res.status(400).json({
        success: false,
        message: "You already have an active subscription",
      });
    }

    // Create Stripe customer if missing
    if (!user.stripeCustomerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        name: user.name,
        metadata: {
          userId: user._id.toString(),
        },
      });

      user.stripeCustomerId = customer.id;
      await user.save();
    }

    const setupIntent = await stripe.setupIntents.create({
      customer: user.stripeCustomerId,
      payment_method_types: ["card"],
      usage: "off_session",
    });

    const ephemeralKey = await stripe.ephemeralKeys.create(
      { customer: user.stripeCustomerId },
      { apiVersion: "2025-08-27.basil" }
    );

    return res.json({
      success: true,
      setupIntentClientSecret: setupIntent.client_secret,
      customerId: user.stripeCustomerId,
      customerEmail: user.email,
      ephemeralKey: ephemeralKey.secret,
      priceId: PRICE_IDS[plan],
      planType: plan,
    });
  } catch (err) {
    console.error("Mobile Subscription Error:", err);

    return res.status(500).json({
      success: false,
      message: "Error creating mobile subscription",
    });
  }
};


// =====================================================
// CREATE ONE-TIME PAYMENT - LIFETIME MEMBERSHIP
// =====================================================

exports.createOneTimePayment = async (req, res) => {
  try {
    const { email, amount } = req.body;

    if (!email || amount === undefined || amount === null) {
      return res.status(400).json({
        success: false,
        message: "Email and amount are required",
      });
    }

    const paymentAmount = Number(amount);

    // Only whole USD amounts from $1 to $500
    if (
      !Number.isInteger(paymentAmount) ||
      paymentAmount < 1 ||
      paymentAmount > 500
    ) {
      return res.status(400).json({
        success: false,
        message: "Amount must be between $1 and $500",
      });
    }

    const user = await User.findOne({
      email: email.toLowerCase().trim(),
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    if (!user.verified) {
      return res.status(403).json({
        success: false,
        message: "Email not verified",
      });
    }

    if (isLifetimeMember(user)) {
      return res.status(400).json({
        success: false,
        message: "You already have Lifetime Premium Membership",
      });
    }

    // Prevent a second recurring charge alongside a lifetime purchase.
    if (isActiveRecurringMember(user)) {
      return res.status(400).json({
        success: false,
        message:
          "You already have an active subscription. Cancel it before purchasing Lifetime Membership.",
      });
    }

    // Create Stripe customer if missing
    if (!user.stripeCustomerId) {
      const customer = await stripe.customers.create({
        email: user.email,
        name: user.name,
        metadata: {
          userId: user._id.toString(),
        },
      });

      user.stripeCustomerId = customer.id;
      await user.save();
    }

    // Update Stripe customer description
    await stripe.customers.update(user.stripeCustomerId, {
      description: "Subscribed via One-Time Payment",
    });

    const amountInCents = paymentAmount * 100;

    const paymentIntent = await stripe.paymentIntents.create({
      amount: amountInCents,
      currency: "usd",
      customer: user.stripeCustomerId,
      automatic_payment_methods: {
        enabled: true,
      },
      receipt_email: user.email,
      description: "Wasil App Lifetime Premium Membership",
      metadata: {
        userId: user._id.toString(),
        email: user.email,
        planType: "lifetime",
        paymentType: "one_time",
        amount: paymentAmount.toString(),
      },
    });

    return res.json({
      success: true,
      clientSecret: paymentIntent.client_secret,
      paymentIntentId: paymentIntent.id,
      amount: paymentAmount,
      currency: "USD",
      planType: "lifetime",
    });
  } catch (err) {
    console.error("One-Time Payment Error:", err);

    return res.status(500).json({
      success: false,
      message: "Unable to create one-time payment",
    });
  }
};


// =====================================================
// RETRIEVE SETUP INTENT
// =====================================================

exports.retrieveSetupIntent = async (req, res) => {
  try {
    const { clientSecret } = req.body;

    if (!clientSecret) {
      return res.status(400).json({
        success: false,
        message: "Missing clientSecret",
      });
    }

    const setupIntentId = clientSecret.split("_secret")[0];

    if (!setupIntentId.startsWith("seti_")) {
      return res.status(400).json({
        success: false,
        message: "Invalid SetupIntent client secret",
      });
    }

    const setupIntent = await stripe.setupIntents.retrieve(
      setupIntentId
    );

    if (setupIntent.status !== "succeeded") {
      return res.status(400).json({
        success: false,
        message: "Payment method setup is not complete",
      });
    }

    return res.json({
      success: true,
      paymentMethodId: getStripeId(setupIntent.payment_method),
    });
  } catch (err) {
    console.error("Retrieve SetupIntent Error:", err);

    return res.status(500).json({
      success: false,
      message: "Failed to retrieve SetupIntent",
    });
  }
};


// =====================================================
// COMPLETE RECURRING SUBSCRIPTION
// =====================================================

exports.completeSubscription = async (req, res) => {
  try {
    const { email, priceId, paymentMethodId } = req.body;

    if (!email || !priceId || !paymentMethodId) {
      return res.status(400).json({
        success: false,
        message: "Missing required fields",
      });
    }

    const plan = Object.keys(PRICE_IDS).find(
      (key) => PRICE_IDS[key] === priceId
    );

    if (!plan) {
      return res.status(400).json({
        success: false,
        message: "Invalid subscription price",
      });
    }

    const user = await User.findOne({
      email: email.toLowerCase().trim(),
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    if (!user.verified) {
      return res.status(403).json({
        success: false,
        message: "Email not verified",
      });
    }

    if (isLifetimeMember(user)) {
      return res.status(400).json({
        success: false,
        message: "You already have Lifetime Premium Membership",
      });
    }

    if (isActiveRecurringMember(user)) {
      return res.status(400).json({
        success: false,
        message: "You already have an active subscription",
      });
    }

    if (!user.stripeCustomerId) {
      return res.status(400).json({
        success: false,
        message: "Stripe customer not found. Please restart payment.",
      });
    }

    // Check whether the payment method is already attached
    const existingPMs = await stripe.paymentMethods.list({
      customer: user.stripeCustomerId,
      type: "card",
    });

    const alreadyAttached = existingPMs.data.some(
      (pm) => pm.id === paymentMethodId
    );

    if (!alreadyAttached) {
      await stripe.paymentMethods.attach(paymentMethodId, {
        customer: user.stripeCustomerId,
      });
    }

    // Set default payment method
    await stripe.customers.update(user.stripeCustomerId, {
      invoice_settings: {
        default_payment_method: paymentMethodId,
      },
    });

    const pm = await stripe.paymentMethods.retrieve(paymentMethodId);

    await stripe.customers.update(user.stripeCustomerId, {
      name: pm.billing_details?.name || user.name,
      phone: pm.billing_details?.phone || undefined,
      address: pm.billing_details?.address || undefined,
      description: `Subscribed via ${plan} plan`,
    });

    const subscription = await stripe.subscriptions.create({
      customer: user.stripeCustomerId,
      items: [{ price: priceId }],
      expand: ["latest_invoice.payment_intent"],
      payment_behavior: "allow_incomplete",
    });

    const paymentIntent =
      subscription.latest_invoice?.payment_intent;

    const isPaid =
      paymentIntent?.status === "succeeded" ||
      ["active", "trialing"].includes(subscription.status);

    user.subscriptionId = subscription.id;
    user.isSubscriber = isPaid;
    user.subscriptionStatus = subscription.status;
    user.planType = plan;

    const subscriptionItem = subscription.items?.data?.[0];

    const periodEnd =
      subscriptionItem?.current_period_end ??
      subscription.current_period_end;

    if (Number.isFinite(periodEnd)) {
      user.currentPeriodEnd = new Date(periodEnd * 1000);
    }

    if (paymentIntent?.amount_received) {
      user.lastPaymentAmount = paymentIntent.amount_received;
    }

    await user.save();

    console.log("Subscription created:", subscription.id);

    return res.json({
      success: true,
      isSubscriber: user.isSubscriber,
      subscriptionStatus: user.subscriptionStatus,
      subscriptionId: subscription.id,
      planType: user.planType,
    });
  } catch (err) {
    console.error("Complete Subscription Error:", err);

    return res.status(500).json({
      success: false,
      message: "Subscription creation failed",
    });
  }
};


// =====================================================
// STRIPE WEBHOOK
// =====================================================

exports.webhook = async (req, res) => {
  const sig = req.headers["stripe-signature"];
  let event;

  try {
    event = stripe.webhooks.constructEvent(
      req.body,
      sig,
      process.env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error("Webhook signature failed:", err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  try {
    console.log("Stripe event:", event.type, event.id);

    switch (event.type) {

      // -----------------------------------------------
      // RECURRING PAYMENT SUCCESS
      // -----------------------------------------------

      case "invoice.payment_succeeded": {
        const invoice = event.data.object;

        const customerId = getStripeId(invoice.customer);

        const user = await User.findOne({
          stripeCustomerId: customerId,
        });

        if (!user) break;

        // Never let subscription events overwrite lifetime
        if (user.planType === "lifetime") break;

        const subscriptionId = getStripeId(
          invoice.subscription ||
          invoice.parent?.subscription_details?.subscription
        );

        // Ignore non-subscription invoices
        if (!subscriptionId) {
          console.log("No subscription ID found in invoice:", invoice.id);
          console.log("Invoice parent:", JSON.stringify(invoice.parent, null, 2));
          break;
        }

        console.log("Recurring invoice subscription ID:", subscriptionId);

        const subscription = await stripe.subscriptions.retrieve(
          subscriptionId
        );

        // Ignore events from an older subscription
        if (
          user.subscriptionId &&
          user.subscriptionId !== subscription.id
        ) {
          break;
        }

        const interval =
          subscription.items.data[0]?.price?.recurring?.interval;

        const planType =
          interval === "year" ? "yearly" : "monthly";

        user.isSubscriber = true;
        user.subscriptionStatus = subscription.status;
        user.planType = planType;
        user.subscriptionId = subscription.id;

        const subscriptionItem = subscription.items?.data?.[0];

        // Stripe Basil API: billing period is available on the subscription item
        // and on the subscription invoice line. Use the matching line as fallback.
        const subscriptionLine = invoice.lines?.data?.find(
          (line) =>
            line.parent?.type === "subscription_item_details" ||
            line.type === "subscription"
        );

        const startTimestamp =
          subscriptionItem?.current_period_start ??
          subscription.current_period_start ??
          subscriptionLine?.period?.start ??
          invoice.created;

        const endTimestamp =
          subscriptionItem?.current_period_end ??
          subscription.current_period_end ??
          subscriptionLine?.period?.end;

        if (Number.isFinite(endTimestamp)) {
          user.currentPeriodEnd = new Date(endTimestamp * 1000);
        }

        if (invoice.amount_paid !== undefined) {
          user.lastPaymentAmount = invoice.amount_paid;
        }

        await user.save();
        // Prevent duplicate invoice emails for the same Stripe invoice
const invoiceClaim = await User.collection.updateOne(
  { _id: user._id },
  {
    $addToSet: {
      processedInvoiceIds: invoice.id,
    },
  }
);

if (invoiceClaim.modifiedCount === 0) {
  console.log("Invoice email already processed:", invoice.id);
  break;
}
console.log("INVOICE CLAIM RESULT:", {
  invoiceId: invoice.id,
  eventId: event.id,
  eventType: event.type,
  modifiedCount: invoiceClaim.modifiedCount,
});

        // Invoice email
        const amountPaid = (
          (invoice.amount_paid || 0) / 100
        ).toFixed(2);

        const currency =
          invoice.currency?.toUpperCase() || "USD";

        const invoiceUrl = invoice.hosted_invoice_url;

        // Accept Stripe Unix timestamps and the MongoDB Date saved on the user.
        const formatEmailDate = (value) => {
          if (value === null || value === undefined || value === "") {
            return "N/A";
          }

          const date =
            value instanceof Date
              ? value
              : typeof value === "number"
                ? new Date(value < 1e12 ? value * 1000 : value)
                : new Date(value);

          return Number.isNaN(date.getTime())
            ? "N/A"
            : date.toLocaleDateString("en-US");
        };

        const startDate = formatEmailDate(
          startTimestamp ?? invoice.created
        );

        const endDate = formatEmailDate(
          endTimestamp ?? user.currentPeriodEnd
        );

        console.log("FINAL EMAIL DATES:", {
          startDate,
          endDate,
          invoiceCreated: invoice.created,
          stripePeriodStart: startTimestamp,
          stripePeriodEnd: endTimestamp,
          mongoPeriodEnd: user.currentPeriodEnd,
        });

        const safeName = escapeHtml(user.name);

        const invoiceLink = invoiceUrl
          ? `<a href="${invoiceUrl}" style="background:#DAA520;color:white;padding:10px 18px;border-radius:5px;text-decoration:none;">Download Invoice</a>`
          : "";

        const emailHtml = `
          <div style="font-family:Arial,sans-serif;background:#f5f5f5;padding:20px;">
            <div style="max-width:600px;margin:0 auto;background:#fff;border-radius:10px;">
              <div style="background:#DAA520;padding:20px;text-align:center;color:#fff;">
                <h2>Wasil App</h2>
                <p>Subscription Invoice</p>
              </div>
              <div style="padding:25px;">
                <p>Assalamu Alaikum <strong>${safeName}</strong>,</p>
                <p>Your subscription payment has been successfully received.</p>

                <table style="width:100%;border-collapse:collapse;">
                  <tr>
                    <td><strong>Amount Paid</strong></td>
                    <td>${amountPaid} ${currency}</td>
                  </tr>
                  <tr>
                    <td><strong>Plan</strong></td>
                    <td>${planType} Membership</td>
                  </tr>
                  <tr>
                    <td><strong>Subscription Period</strong></td>
                    <td>${startDate} - ${endDate}</td>
                  </tr>
                </table>

                <div style="margin-top:20px;text-align:center;">
                  ${invoiceLink}
                </div>
              </div>
            </div>
          </div>
        `;

       try {
  await sendEmail(
    user.email,
    "Wasil App – Your Subscription Invoice",
    emailHtml,
    true
  );

  console.log("Subscription invoice email sent:", user.email);
  console.log("SUBSCRIPTION EMAIL SENT:", {
  email: user.email,
  invoiceId: invoice.id,
  eventId: event.id,
});
} catch (emailError) {
  await User.collection.updateOne(
    { _id: user._id },
    {
      $pull: {
        processedInvoiceIds: invoice.id,
      },
    }
  );

  throw emailError;
}
        break;
      }
            // -----------------------------------------------
      // ONE-TIME PAYMENT SUCCESS - LIFETIME PREMIUM
      // -----------------------------------------------

      case "payment_intent.succeeded": {
        const paymentIntent = event.data.object;

        if (
          paymentIntent.metadata?.paymentType !== "one_time" ||
          paymentIntent.metadata?.planType !== "lifetime"
        ) {
          break;
        }

        const userId = paymentIntent.metadata?.userId;

        if (!userId) {
          console.error("Lifetime payment missing userId metadata");
          break;
        }

        const user = await User.findById(userId);

        if (!user) {
          console.error("User not found for lifetime payment:", userId);
          break;
        }

        const paymentCustomerId = getStripeId(
          paymentIntent.customer
        );

        // Verify this payment belongs to this user's Stripe customer
        if (
          !user.stripeCustomerId ||
          paymentCustomerId !== user.stripeCustomerId
        ) {
          console.error("Lifetime payment customer mismatch");
          break;
        }

        // Verify payment status, currency, amount and metadata
        const metadataAmount = Number(
          paymentIntent.metadata.amount
        );

        if (
          paymentIntent.status !== "succeeded" ||
          paymentIntent.currency !== "usd" ||
          paymentIntent.amount_received !== paymentIntent.amount ||
          !Number.isInteger(metadataAmount) ||
          metadataAmount < 1 ||
          metadataAmount > 500 ||
          paymentIntent.amount !== metadataAmount * 100
        ) {
          console.error("Lifetime payment verification failed");
          break;
        }

        // Check whether this payment was already processed
        if (user.oneTimePaymentIntentId) {
          if (user.oneTimePaymentIntentId !== paymentIntent.id) {
            console.error("User already has a different lifetime payment");
            break;
          }

          console.log("Lifetime payment already activated");
        } else {
          // Activate lifetime membership
          user.isSubscriber = true;
          user.planType = "lifetime";
          user.subscriptionStatus = "active";
          user.subscriptionId = null;
          user.currentPeriodEnd = null;
          user.lastPaymentAmount = paymentIntent.amount_received;
          user.oneTimePaymentIntentId = paymentIntent.id;

          await user.save();

          console.log(
            "Lifetime Premium Activated:",
            user.email,
            paymentIntent.id
          );
        }

        // -----------------------------------------------
        // SAVE BILLING ADDRESS TO STRIPE CUSTOMER
        // -----------------------------------------------

        const paymentMethodId = getStripeId(
          paymentIntent.payment_method
        );

        if (paymentMethodId && user.stripeCustomerId) {
          const paymentMethod = await stripe.paymentMethods.retrieve(
            paymentMethodId
          );

          const billingDetails = paymentMethod.billing_details || {};
          const billingAddress = billingDetails.address || {};

          const customerUpdate = {
            description: "Subscribed via One-Time Lifetime Plan",
          };

          if (billingDetails.name) {
            customerUpdate.name = billingDetails.name;
          }

          if (billingDetails.phone) {
            customerUpdate.phone = billingDetails.phone;
          }

          if (billingAddress.country) {
            customerUpdate.address = {
              line1: billingAddress.line1 || undefined,
              line2: billingAddress.line2 || undefined,
              city: billingAddress.city || undefined,
              state: billingAddress.state || undefined,
              postal_code: billingAddress.postal_code || undefined,
              country: billingAddress.country,
            };
          }

          await stripe.customers.update(
            user.stripeCustomerId,
            customerUpdate
          );

          console.log(
            "Stripe customer billing address updated:",
            billingAddress.country || "Country not provided"
          );
        }

        // Send Lifetime confirmation email only once
        if (!user.lifetimeConfirmationEmailSentAt) {
          const amountPaid = (
            paymentIntent.amount_received / 100
          ).toFixed(2);

          const currency = paymentIntent.currency.toUpperCase();

          const safeName = escapeHtml(user.name || "Member");

          const emailHtml = `
            <div style="font-family:Arial,sans-serif;background:#f5f5f5;padding:20px;">
              <div style="max-width:600px;margin:0 auto;background:#fff;border-radius:10px;overflow:hidden;">

                <div style="background:#DAA520;padding:20px;text-align:center;color:#fff;">
                  <h2>Wasil App</h2>
                  <p>Lifetime Premium Membership</p>
                </div>

                <div style="padding:25px;">
                  <p>Assalamu Alaikum <strong>${safeName}</strong>,</p>

                  <p>
                    Alhamdulillah! Your payment has been successfully received.
                    Your Lifetime Premium Membership is now active.
                  </p>

                  <table style="width:100%;border-collapse:collapse;">
                    <tr>
                      <td style="padding:10px;border-bottom:1px solid #eee;">
                        <strong>Amount Paid</strong>
                      </td>
                      <td style="padding:10px;border-bottom:1px solid #eee;">
                        ${amountPaid} ${currency}
                      </td>
                    </tr>

                    <tr>
                      <td style="padding:10px;border-bottom:1px solid #eee;">
                        <strong>Membership</strong>
                      </td>
                      <td style="padding:10px;border-bottom:1px solid #eee;">
                        Lifetime Premium
                      </td>
                    </tr>

                    <tr>
                      <td style="padding:10px;border-bottom:1px solid #eee;">
                        <strong>Status</strong>
                      </td>
                      <td style="padding:10px;border-bottom:1px solid #eee;color:green;">
                        Active
                      </td>
                    </tr>
                  </table>

                  <p style="margin-top:25px;">
                    Thank you for supporting Wasil App.
                    May Allah reward you for your support.
                  </p>

                  <p>JazakAllah Khair,<br/>Wasil App Team</p>
                </div>

              </div>
            </div>
          `;

          await sendEmail(
            user.email,
            "Wasil App – Lifetime Premium Activated",
            emailHtml,
            true
          );

          // Save email sent status after successful email delivery
          user.lifetimeConfirmationEmailSentAt = new Date();
          await user.save();

          console.log("Lifetime confirmation email sent:", user.email);
        } else {
          console.log("Lifetime confirmation email already sent:", user.email);
        }

        break;
      }


      // -----------------------------------------------
      // RECURRING PAYMENT FAILED
      // -----------------------------------------------

      case "invoice.payment_failed": {
        const invoice = event.data.object;

        const customerId = getStripeId(invoice.customer);

        const user = await User.findOne({
          stripeCustomerId: customerId,
        });

        if (!user) break;
        if (user.planType === "lifetime") break;

        const subscriptionId = getStripeId(invoice.subscription);

        if (
          subscriptionId &&
          user.subscriptionId &&
          subscriptionId !== user.subscriptionId
        ) {
          break;
        }

        user.subscriptionStatus = "past_due";
        user.isSubscriber = false;

        await user.save();

        console.log("Subscription payment failed:", user.email);
        break;
      }


      // -----------------------------------------------
      // SUBSCRIPTION DELETED
      // -----------------------------------------------

      case "customer.subscription.deleted": {
        const subscription = event.data.object;

        const user = await User.findOne({
          stripeCustomerId: getStripeId(subscription.customer),
        });

        if (!user) break;
        if (user.planType === "lifetime") break;

        // Ignore old subscription deletion events
        if (
          user.subscriptionId &&
          user.subscriptionId !== subscription.id
        ) {
          break;
        }

        user.isSubscriber = false;
        user.subscriptionStatus = "canceled";
        user.currentPeriodEnd = null;
        user.subscriptionId = null;

        await user.save();

        console.log("Subscription canceled:", user.email);
        break;
      }


      // -----------------------------------------------
      // SUBSCRIPTION UPDATED
      // -----------------------------------------------

      case "customer.subscription.updated": {
        const subscription = event.data.object;

        const user = await User.findOne({
          stripeCustomerId: getStripeId(subscription.customer),
        });

        if (!user) break;
        if (user.planType === "lifetime") break;

        // Ignore events from an older subscription
        if (
          user.subscriptionId &&
          user.subscriptionId !== subscription.id
        ) {
          break;
        }

        const interval =
          subscription.items.data[0]?.price?.recurring?.interval;

        if (interval) {
          user.planType =
            interval === "year" ? "yearly" : "monthly";
        }

        user.subscriptionId = subscription.id;
        user.subscriptionStatus = subscription.status;

        user.isSubscriber = [
          "active",
          "trialing",
        ].includes(subscription.status);

        const subscriptionItem = subscription.items?.data?.[0];

        const endTimestamp =
          subscriptionItem?.current_period_end ??
          subscription.current_period_end;

        if (Number.isFinite(endTimestamp)) {
          user.currentPeriodEnd = new Date(endTimestamp * 1000);
        }

        if (
          ["canceled", "unpaid", "incomplete_expired"].includes(
            subscription.status
          )
        ) {
          user.isSubscriber = false;
        }

        await user.save();

        console.log(
          "Subscription updated:",
          user.email,
          subscription.status
        );

        break;
      }


      default:
        break;
    }

    return res.sendStatus(200);
  } catch (err) {
    console.error("Webhook handler failed:", err);

    return res.status(500).send("Webhook Error");
  }
};


// =====================================================
// CANCEL SUBSCRIPTION
// =====================================================

exports.cancelSubscription = async (req, res) => {
  try {
    const { subscriptionId } = req.body;

    if (!subscriptionId) {
      return res.status(400).json({
        success: false,
        message: "Subscription ID required",
      });
    }

    const user = await User.findOne({
      subscriptionId,
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "Subscription not found for this user",
      });
    }

    if (user.planType === "lifetime") {
      return res.status(400).json({
        success: false,
        message: "Lifetime membership cannot be canceled",
      });
    }

    const deleted = await stripe.subscriptions.del(
      subscriptionId
    );

    // Webhook will also update this record
    return res.json({
      success: true,
      deleted,
    });
  } catch (err) {
    console.error("Cancel subscription error:", err);

    return res.status(500).json({
      success: false,
      message: "Failed to cancel subscription",
    });
  }
};


// =====================================================
// CHECK SUBSCRIPTION STATUS
// =====================================================

exports.checkSubscriptionByEmail = async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({
        success: false,
        message: "Email is required",
      });
    }

    const user = await User.findOne({
      email: email.toLowerCase().trim(),
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: "User not found",
      });
    }

    // Lifetime membership never expires
    const lifetimeMember = isLifetimeMember(user);

    // Monthly / yearly membership
    const recurringMember = isActiveRecurringMember(user);

    const isActiveSubscriber =
      lifetimeMember || recurringMember;

    // Expire recurring membership when its period has ended
    if (
      !isActiveSubscriber &&
      user.planType !== "lifetime" &&
      user.isSubscriber === true
    ) {
      user.isSubscriber = false;
      user.subscriptionStatus = "expired";
      await user.save();
    }

    return res.json({
      success: true,
      isSubscriber: isActiveSubscriber,
      planType: isActiveSubscriber ? user.planType : null,
      subscriptionStatus: isActiveSubscriber
        ? "active"
        : user.subscriptionStatus || "inactive",
      currentPeriodEnd: isActiveSubscriber
        ? user.currentPeriodEnd
        : null,
    });
  } catch (err) {
    console.error("Check subscription error:", err);

    return res.status(500).json({
      success: false,
      message: "Failed to check subscription",
    });
  }
};