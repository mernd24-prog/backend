const { ReportSalesRepository } = require("./report-sales.repository");
const { rangeStart, rangeEnd } = require("../../../shared/domain/reporting-metrics");
const { AnalyticsModel } = require("../models/analytics.model");
const { knex } = require("../../../infrastructure/postgres/postgres-client");
const { ReturnModel } = require("../../returns/models/return.model");
const { UserModel } = require("../../user/models/user.model");
const { ProductModel } = require("../../product/models/product.model");

const DELIVERED_ORDER_STATUSES = ["delivered", "fulfilled", "completed"];
const CANCELLED_ORDER_STATUSES = ["cancelled", "payment_failed"];
const RETURNED_ORDER_STATUSES = ["return_requested", "return_approved", "partially_returned", "returned"];
const REFUNDED_PAYMENT_STATUSES = ["refunded", "partially_refunded"];
const SUCCESS_SHIPMENT_STATUSES = ["delivered"];
const FAILED_SHIPMENT_STATUSES = ["failed", "cancelled", "rto", "lost", "damaged"];
const RETURN_REFUNDED_STATUSES = ["refunded", "partially_refunded"];

class AnalyticsRepository {
  async create(payload) {
    return AnalyticsModel.create(payload);
  }

  async list(limit = 20) {
    return AnalyticsModel.find({}).sort({ createdAt: -1 }).limit(limit);
  }

  async getSellerDashboard({ sellerId, fromDate = null, toDate = null, recentLimit = 10 } = {}) {
    const [
      orderSummary,
      financeSummary,
      payoutSummary,
      deliverySummary,
      returnSummary,
      productViews,
      recentOrders,
      salesDetails,
      orderPerformance,
    ] = await Promise.all([
      this.getSellerOrderSummary(sellerId, { fromDate, toDate }),
      this.getSellerFinanceSummary(sellerId, { fromDate, toDate }),
      this.getSellerPayoutSummary(sellerId, { fromDate, toDate }),
      this.getSellerDeliverySummary(sellerId, { fromDate, toDate }),
      this.getReturnSummary({ sellerId, fromDate, toDate }),
      this.getSellerProductViews(sellerId, { fromDate, toDate }),
      this.getSellerRecentOrders(sellerId, { fromDate, toDate, limit: recentLimit }),
      this.getSellerSalesDetails(sellerId, { fromDate, toDate, limit: recentLimit }),
      this.getOrderPerformance({ sellerId, fromDate, toDate }),
    ]);

    const returnRate = this.rate(returnSummary.returnCount, orderSummary.orderCount);
    const deliverySuccessRate = this.rate(deliverySummary.deliveredShipments, deliverySummary.totalShipments);

    return {
      sellerId,
      currency: orderSummary.currency || financeSummary.currency || "INR",
      window: this.buildWindow(fromDate, toDate),
      orders: orderSummary,
      finance: financeSummary,
      payouts: payoutSummary,
      returns: {
        ...returnSummary,
        returnRate,
      },
      delivery: {
        ...deliverySummary,
        successRate: deliverySuccessRate,
      },
      salesSummary: this.composeSellerSalesSummary({
        fromDate,
        toDate,
        orderSummary,
        financeSummary,
        returnSummary,
        productViews,
      }),
      salesDetails,
      orderPerformance,
      recentOrders,
    };
  }

  async getAdminDashboard({ fromDate = null, toDate = null, topSellerLimit = 10, fullReport = false } = {}) {
    const [
      orderSummary,
      statusBreakdown,
      paymentSummary,
      financeSummary,
      payoutSummary,
      deliverySummary,
      returnSummary,
      sellerPerformance,
      salesDetails,
      orderPerformance,
    ] = await Promise.all([
      this.getAdminOrderSummary({ fromDate, toDate }),
      this.getOrderStatusBreakdown({ fromDate, toDate }),
      this.getPaymentSummary({ fromDate, toDate }),
      this.getAdminFinanceSummary({ fromDate, toDate }),
      this.getAdminPayoutSummary({ fromDate, toDate }),
      this.getAdminDeliverySummary({ fromDate, toDate }),
      this.getReturnSummary({ fromDate, toDate }),
      this.getSellerPerformance({ fromDate, toDate, limit: fullReport ? null : topSellerLimit }),
      this.getSellerSalesDetails(null, { fromDate, toDate, limit: fullReport ? null : 10 }),
      this.getOrderPerformance({ fromDate, toDate }),
    ]);

    return {
      currency: orderSummary.currency || financeSummary.currency || "INR",
      window: this.buildWindow(fromDate, toDate),
      orders: {
        ...orderSummary,
        statusBreakdown,
      },
      payments: paymentSummary,
      finance: financeSummary,
      payouts: payoutSummary,
      returns: {
        ...returnSummary,
        returnRate: this.rate(returnSummary.returnCount, orderSummary.orderCount),
      },
      delivery: {
        ...deliverySummary,
        successRate: this.rate(deliverySummary.deliveredShipments, deliverySummary.totalShipments),
      },
      sellerPerformance,
      salesDetails,
      orderPerformance,
      salesSummary: this.composeSellerSalesSummary({ fromDate, toDate,
        orderSummary: { ...orderSummary, totalSalesAmount: orderSummary.gmvAmount },
        financeSummary: { ...financeSummary, commissionAmount: financeSummary.commissionRevenueAmount, netSellerRevenue: financeSummary.sellerPayableAmount }, returnSummary }),
    };
  }

  async getOrderPerformance({ sellerId, fromDate, toDate } = {}) {
    const items = await new ReportSalesRepository().getItems({ sellerId, fromDate, toDate });
    const groups = new Map();
    for (const item of items) {
      const value = new Date(item.order_date);
      if (Number.isNaN(value.getTime())) continue;
      const key = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata', year: 'numeric', month: '2-digit', day: '2-digit' }).format(value);
      if (!groups.has(key)) groups.set(key, { date: key, label: key, orders: new Set(), revenue: 0 });
      const group = groups.get(key);
      group.orders.add(String(item.order_id));
      group.revenue += item.report.revenue;
    }
    return [...groups.values()].sort((a, b) => a.date.localeCompare(b.date)).map(row => ({
      date: row.date, label: row.label, orders: row.orders.size, revenue: this.money(row.revenue),
      averageOrderValue: this.average(row.revenue, row.orders.size),
    }));
  }

  async getSellerOrderSummary(sellerId, range = {}) {
    const report = new ReportSalesRepository();
    const reportItems = await report.getItems({ sellerId, ...range });
    const totals = report.summarize(reportItems);
    const adjusted = key => this.money(reportItems.reduce((sum, item) => {
      const fraction = item.report.grossRevenue > 0 ? item.report.revenue / item.report.grossRevenue : 0;
      return sum + Number(item[key] || 0) * fraction;
    }, 0));
    const row = await knex("order_items as oi")
      .join("orders as o", "o.id", "oi.order_id")
      .where("oi.seller_id", sellerId)
      .modify((builder) => this.applyDateRange(builder, range, "o.created_at"))
      .select(knex.raw(`
        COUNT(DISTINCT o.id)::INT AS order_count,
        COUNT(DISTINCT o.id) FILTER (WHERE o.status IN (${this.bindings(DELIVERED_ORDER_STATUSES)}))::INT AS delivered_orders,
        COUNT(DISTINCT o.id) FILTER (WHERE o.status IN (${this.bindings(CANCELLED_ORDER_STATUSES)}))::INT AS cancelled_orders,
        COUNT(DISTINCT o.id) FILTER (WHERE o.status IN (${this.bindings(RETURNED_ORDER_STATUSES)}))::INT AS returned_orders,
        COUNT(DISTINCT o.id) FILTER (WHERE o.payment_status IN (${this.bindings(REFUNDED_PAYMENT_STATUSES)}))::INT AS refunded_orders,
        COALESCE(SUM(oi.quantity), 0)::INT AS total_products_sold,
        COALESCE(SUM(oi.line_total), 0)::NUMERIC AS total_sales_amount,
        COALESCE(SUM(oi.discount_amount), 0)::NUMERIC AS discount_amount,
        COALESCE(SUM(oi.tax_amount), 0)::NUMERIC AS gst_amount,
        COALESCE(SUM(oi.platform_fee_amount), 0)::NUMERIC AS commission_amount,
        COALESCE(SUM(${this.jsonNumberSql("oi.pricing_snapshot", "platformFeeTaxAmount")}), 0)::NUMERIC AS commission_tax_amount,
        COALESCE(SUM(${this.jsonNumberSql("oi.pricing_snapshot", "sellerPayoutBaseAmount")}), 0)::NUMERIC AS seller_payout_base_amount,
        MAX(o.currency) AS currency
      `, [
        ...DELIVERED_ORDER_STATUSES,
        ...CANCELLED_ORDER_STATUSES,
        ...RETURNED_ORDER_STATUSES,
        ...REFUNDED_PAYMENT_STATUSES,
      ]))
      .first();

    return {
      orderCount: Number(row?.order_count || 0),
      deliveredOrders: Number(row?.delivered_orders || 0),
      cancelledOrders: Number(row?.cancelled_orders || 0),
      returnedOrders: Number(row?.returned_orders || 0),
      refundedOrders: Number(row?.refunded_orders || 0),
      totalProductsSold: totals.purchases,
      totalSalesAmount: totals.revenue,
      gmvAmount: totals.revenue,
      grossSalesAmount: totals.grossRevenue,
      completedReturnRefundAmount: totals.refundAmount,
      saleOrderCount: totals.saleOrderCount,
      discountAmount: adjusted("discount_amount"),
      gstAmount: adjusted("tax_amount"),
      commissionAmount: adjusted("platform_fee_amount"),
      commissionTaxAmount: this.money(row?.commission_tax_amount),
      sellerPayoutBaseAmount: this.money(row?.seller_payout_base_amount),
      averageOrderValue: this.average(totals.revenue, totals.saleOrderCount),
      currency: row?.currency || "INR",
    };
  }

  async getSellerFinanceSummary(sellerId, range = {}) {
    const row = await knex("seller_commissions")
      .where("seller_id", sellerId)
      .modify((builder) => this.applyDateRange(builder, range, "created_at"))
      .select(knex.raw(`
        COUNT(*)::INT AS commission_count,
        COALESCE(SUM(amount), 0)::NUMERIC AS gross_amount,
        COALESCE(SUM(commission_amount), 0)::NUMERIC AS commission_amount,
        COALESCE(SUM(tax_amount), 0)::NUMERIC AS commission_tax_amount,
        COALESCE(SUM(refund_amount), 0)::NUMERIC AS refund_adjustment_amount,
        COALESCE(SUM(net_amount), 0)::NUMERIC AS net_seller_revenue,
        COALESCE(SUM(${this.jsonNumberSql("metadata", "sellerDeliveryChargeAmount")}), 0)::NUMERIC AS shipping_amount,
        COALESCE(SUM(${this.jsonNumberSql("metadata", "shippingDeductionAmount")}), 0)::NUMERIC AS shipping_deduction_amount,
        COUNT(*) FILTER (WHERE status = 'pending')::INT AS pending_count,
        COUNT(*) FILTER (WHERE status = 'paid')::INT AS paid_count,
        MAX(currency) AS currency
      `))
      .first();

    return {
      commissionCount: Number(row?.commission_count || 0),
      grossAmount: this.money(row?.gross_amount),
      commissionAmount: this.money(row?.commission_amount),
      commissionTaxAmount: this.money(row?.commission_tax_amount),
      refundAdjustmentAmount: this.money(row?.refund_adjustment_amount),
      netSellerRevenue: this.money(row?.net_seller_revenue),
      shippingAmount: this.money(row?.shipping_amount),
      shippingDeductionAmount: this.money(row?.shipping_deduction_amount),
      pendingCommissionCount: Number(row?.pending_count || 0),
      paidCommissionCount: Number(row?.paid_count || 0),
      currency: row?.currency || "INR",
    };
  }

  async getSellerPayoutSummary(sellerId, range = {}) {
    const rows = await knex("seller_payouts")
      .where("seller_id", sellerId)
      .modify((builder) => this.applyDateRange(builder, range, "created_at"))
      .select("status")
      .count({ count: "*" })
      .sum({ net_amount: "net_amount" })
      .sum({ gross_amount: "total_amount" })
      .groupBy("status");

    return this.normalizeStatusRows(rows, ["pending", "processing", "completed", "failed"]);
  }

  async getSellerDeliverySummary(sellerId, range = {}) {
    const row = await knex("shipments")
      .where("seller_id", sellerId)
      .modify((builder) => this.applyDateRange(builder, range, "created_at"))
      .select(knex.raw(`
        COUNT(*)::INT AS total_shipments,
        COUNT(*) FILTER (WHERE status IN (${this.bindings(SUCCESS_SHIPMENT_STATUSES)}))::INT AS delivered_shipments,
        COUNT(*) FILTER (WHERE status IN (${this.bindings(FAILED_SHIPMENT_STATUSES)}))::INT AS failed_shipments,
        COUNT(*) FILTER (WHERE status NOT IN (${this.bindings([...SUCCESS_SHIPMENT_STATUSES, ...FAILED_SHIPMENT_STATUSES])}))::INT AS in_progress_shipments
      `, [...SUCCESS_SHIPMENT_STATUSES, ...FAILED_SHIPMENT_STATUSES, ...SUCCESS_SHIPMENT_STATUSES, ...FAILED_SHIPMENT_STATUSES]))
      .first();

    return {
      totalShipments: Number(row?.total_shipments || 0),
      deliveredShipments: Number(row?.delivered_shipments || 0),
      failedShipments: Number(row?.failed_shipments || 0),
      inProgressShipments: Number(row?.in_progress_shipments || 0),
    };
  }

  async getSellerRecentOrders(sellerId, { fromDate = null, toDate = null, limit = 10 } = {}) {
    const orderRows = await knex("order_items as oi")
      .join("orders as o", "o.id", "oi.order_id")
      .where("oi.seller_id", sellerId)
      .modify((builder) => this.applyDateRange(builder, { fromDate, toDate }, "o.created_at"))
      .select(
        "o.id",
        "o.order_number",
        "o.status",
        "o.payment_status",
        "o.delivery_status",
        "o.currency",
        "o.created_at",
      )
      .sum({ seller_amount: "oi.line_total" })
      .sum({ tax_amount: "oi.tax_amount" })
      .groupBy("o.id")
      .orderBy("o.created_at", "desc")
      .limit(Number(limit || 10));

    const orderIds = orderRows.map((row) => row.id);
    const productRows = orderIds.length
      ? await knex("order_items")
        .where("seller_id", sellerId)
        .whereIn("order_id", orderIds)
        .select("order_id", "product_id", "product_title")
        .sum({ units_sold: "quantity" })
        .sum({ revenue: "line_total" })
        .groupBy("order_id", "product_id", "product_title")
      : [];
    const productsByOrderId = productRows.reduce((acc, row) => {
      const key = String(row.order_id);
      if (!acc.has(key)) acc.set(key, []);
      const unitsSold = Number(row.units_sold || 0);
      acc.get(key).push({
        product_id: row.product_id,
        name: row.product_title || "",
        units_sold: unitsSold,
        revenue: this.money(row.revenue),
        productId: row.product_id,
        unitsSold,
      });
      return acc;
    }, new Map());

    return orderRows.map((row) => ({
      id: row.id,
      orderNumber: row.order_number,
      status: row.status,
      paymentStatus: row.payment_status,
      deliveryStatus: row.delivery_status,
      sellerAmount: this.money(row.seller_amount),
      taxAmount: this.money(row.tax_amount),
      currency: row.currency || "INR",
      createdAt: row.created_at,
      products: productsByOrderId.get(String(row.id)) || [],
    }));
  }

  composeSellerSalesSummary({
    fromDate = null,
    toDate = null,
    orderSummary = {},
    financeSummary = {},
    returnSummary = {},
    productViews = 0,
  } = {}) {
    return {
      reportPeriod: this.buildWindow(fromDate, toDate),
      totalRevenue: this.money(orderSummary.totalSalesAmount),
      totalOrders: Number(orderSummary.orderCount || 0),
      totalProductsSold: Number(orderSummary.totalProductsSold || 0),
      completedOrders: Number(orderSummary.deliveredOrders || 0),
      cancelledOrders: Number(orderSummary.cancelledOrders || 0),
      returnedOrders: Number(orderSummary.returnedOrders ?? returnSummary.returnCount ?? 0),
      refundedOrders: Number(orderSummary.refundedOrders ?? returnSummary.refundedCount ?? 0),
      productViews: Number(productViews || 0),
      grossSales: this.money(orderSummary.grossSalesAmount),
      discount: this.money(orderSummary.discountAmount),
      shipping: financeSummary.shippingAmount == null ? null : this.money(financeSummary.shippingAmount),
      refundAmount: this.money(returnSummary.refundAmount),
      commission: this.money(financeSummary.commissionAmount),
      netSellerEarnings: this.money(financeSummary.netSellerRevenue),
    };
  }

  async getSellerSalesDetails(sellerId, { fromDate = null, toDate = null, limit = 10 } = {}) {
    const commissionAggregate = knex("seller_commissions")
      .select("order_item_id")
      .modify(query => { if (sellerId) query.where("seller_id", sellerId); })
      .groupBy("order_item_id")
      .sum({ commission_amount: "commission_amount" })
      .sum({ refund_amount: "refund_amount" })
      .sum({ net_amount: "net_amount" })
      .max({ payout_id: knex.raw("payout_id::text") })
      .max({ commission_status: "status" })
      .sum({ shipping_amount: knex.raw(this.jsonNumberSql("metadata", "sellerDeliveryChargeAmount")) })
      .sum({ shipping_deduction_amount: knex.raw(this.jsonNumberSql("metadata", "shippingDeductionAmount")) })
      .as("sc");

    const rows = await knex("order_items as oi")
      .join("orders as o", "o.id", "oi.order_id")
      .leftJoin(commissionAggregate, "sc.order_item_id", "oi.id")
      .leftJoin("seller_payouts as sp", knex.raw("sp.id::text"), "sc.payout_id")
      .modify(query => { if (sellerId) query.where("oi.seller_id", sellerId); })
      .modify((builder) => this.applyDateRange(builder, { fromDate, toDate }, "o.created_at"))
      .select(
        "o.id as order_id",
        "o.order_number",
        "o.status as order_status",
        "o.payment_status",
        "o.created_at as order_date",
        "o.currency",
        "oi.id as order_item_id",
        "oi.product_title",
        "oi.product_id",
        "oi.product_sku",
        "oi.variant_id",
        "oi.variant_sku",
        "oi.variant_title",
        "oi.category",
        "oi.quantity",
        "oi.unit_price",
        "oi.line_total",
        "oi.discount_amount",
        "oi.tax_amount",
        "oi.payout_status as item_payout_status",
        "sc.commission_status",
        "sc.commission_amount",
        "sc.refund_amount",
        "sc.net_amount",
        "sc.shipping_amount",
        "sc.shipping_deduction_amount",
        "sp.status as payout_status",
        "sp.processed_at as payout_processed_at",
        "sp.scheduled_at as payout_scheduled_at",
        "sp.created_at as payout_created_at",
      )
      .orderBy("o.created_at", "desc")
      .modify(query => { if (limit !== null) query.limit(Number(limit || 10)); });

    const sales = await new ReportSalesRepository().getItems({ sellerId, fromDate, toDate });
    const metrics = new Map(sales.map(row => [String(row.id), row.report]));
    return rows.map((row) => {
      const subtotal = this.money(Number(row.unit_price || 0) * Number(row.quantity || 0));
      const discount = this.money(row.discount_amount);
      const tax = this.money(row.tax_amount);
      const shipping = this.money(row.shipping_amount);
      const shippingDeduction = this.money(row.shipping_deduction_amount);
      const grossAmount = metrics.get(String(row.order_item_id))?.revenue ?? 0;
      return {
        orderId: row.order_number || row.order_id,
        orderUuid: row.order_id,
        orderItemId: row.order_item_id,
        orderDate: row.order_date,
        orderStatus: row.order_status,
        paymentStatus: row.payment_status,
        productName: row.product_title || "",
        productId: row.product_id,
        sku: row.variant_sku || row.product_sku || "",
        variant: row.variant_title || row.variant_sku || row.variant_id || "",
        category: row.category || "",
        quantity: Number(row.quantity || 0),
        unitPrice: this.money(row.unit_price),
        subtotal,
        discount,
        tax,
        shipping,
        grossAmount,
        refundAmount: metrics.get(String(row.order_item_id))?.refundAmount ?? 0,
        commission: this.money(row.commission_amount),
        shippingDeduction,
        netSellerEarnings: this.money(row.net_amount),
        payoutStatus: row.payout_status || row.item_payout_status || row.commission_status || null,
        payoutDate: row.payout_processed_at || row.payout_scheduled_at || row.payout_created_at || null,
        currency: row.currency || "INR",
      };
    });
  }

  async getSellerProductViews(sellerId, { fromDate = null, toDate = null } = {}) {
    const productIds = await ProductModel.distinct("_id", { sellerId: String(sellerId) });
    if (!productIds.length) return 0;

    const productIdStrings = productIds.map((id) => String(id));
    const filter = {
      eventName: "product_view",
      "metadata.productId": { $in: productIdStrings },
    };
    const createdAt = {};
    if (fromDate) createdAt.$gte = new Date(this.normalizeDateRangeStart(fromDate));
    if (toDate) createdAt.$lte = new Date(this.normalizeDateRangeEnd(toDate));
    if (Object.keys(createdAt).length) filter.createdAt = createdAt;

    return AnalyticsModel.countDocuments(filter);
  }

  async getAdminOrderSummary(range = {}) {
    const report = new ReportSalesRepository();
    const reportItems = await report.getItems(range);
    const totals = report.summarize(reportItems);
    const adjusted = key => this.money(reportItems.reduce((sum, item) => sum + Number(item[key] || 0) *
      (item.report.grossRevenue > 0 ? item.report.revenue / item.report.grossRevenue : 0), 0));
    const row = await knex("orders")
      .modify((builder) => this.applyDateRange(builder, range, "created_at"))
      .select(knex.raw(`
        COUNT(*)::INT AS order_count,
        COUNT(*) FILTER (WHERE status IN (${this.bindings(DELIVERED_ORDER_STATUSES)}))::INT AS delivered_orders,
        COUNT(*) FILTER (WHERE status IN (${this.bindings(CANCELLED_ORDER_STATUSES)}))::INT AS cancelled_orders,
        COALESCE(SUM(total_amount), 0)::NUMERIC AS gmv_amount,
        COALESCE(SUM(payable_amount), 0)::NUMERIC AS payable_amount,
        COALESCE(SUM(subtotal_amount), 0)::NUMERIC AS item_subtotal_amount,
        COALESCE(SUM(discount_amount), 0)::NUMERIC AS discount_amount,
        COALESCE(SUM(tax_amount), 0)::NUMERIC AS gst_amount,
        COALESCE(SUM(shipping_fee_amount), 0)::NUMERIC AS shipping_fee_amount,
        MAX(currency) AS currency
      `, [...DELIVERED_ORDER_STATUSES, ...CANCELLED_ORDER_STATUSES]))
      .first();

    return {
      orderCount: Number(row?.order_count || 0),
      deliveredOrders: Number(row?.delivered_orders || 0),
      cancelledOrders: Number(row?.cancelled_orders || 0),
      gmvAmount: totals.revenue,
      grossSalesAmount: totals.grossRevenue,
      totalProductsSold: totals.purchases,
      completedReturnRefundAmount: totals.refundAmount,
      saleOrderCount: totals.saleOrderCount,
      payableAmount: totals.revenue,
      itemSubtotalAmount: adjusted("line_total"),
      discountAmount: adjusted("discount_amount"),
      gstAmount: adjusted("tax_amount"),
      shippingFeeAmount: this.money(row?.shipping_fee_amount),
      averageOrderValue: this.average(totals.revenue, totals.saleOrderCount),
      currency: row?.currency || "INR",
    };
  }

  async getOrderStatusBreakdown(range = {}) {
    const rows = await knex("orders")
      .modify((builder) => this.applyDateRange(builder, range, "created_at"))
      .select("status")
      .count({ count: "*" })
      .sum({ amount: "total_amount" })
      .groupBy("status")
      .orderBy("count", "desc");

    return rows.map((row) => ({
      status: row.status,
      count: Number(row.count || 0),
      amount: this.money(row.amount),
    }));
  }

  async getPaymentSummary(range = {}) {
    const rows = await knex("payments")
      .modify((builder) => this.applyDateRange(builder, range, "created_at"))
      .select("status")
      .count({ count: "*" })
      .sum({ amount: "amount" })
      .groupBy("status");

    const byStatus = this.normalizeStatusRows(rows, ["initiated", "authorized", "captured", "failed", "partially_refunded", "refunded", "cancelled"]);
    return {
      ...byStatus,
      capturedAmount: byStatus.byStatus.captured?.netAmount || 0,
      capturedCount: byStatus.byStatus.captured?.count || 0,
    };
  }

  async getAdminFinanceSummary(range = {}) {
    const [row, customerFeeInvoice, customerFeeCredit] = await Promise.all([
      knex("seller_commissions")
        .modify((builder) => this.applyDateRange(builder, range, "created_at"))
        .select(knex.raw(`
          COUNT(*)::INT AS commission_count,
          COALESCE(SUM(amount), 0)::NUMERIC AS seller_gross_amount,
          COALESCE(SUM(commission_amount), 0)::NUMERIC AS platform_revenue_amount,
          COALESCE(SUM(tax_amount), 0)::NUMERIC AS platform_revenue_tax_amount,
          COALESCE(SUM(refund_amount), 0)::NUMERIC AS refund_adjustment_amount,
          COALESCE(SUM(net_amount), 0)::NUMERIC AS seller_payable_amount,
          MAX(currency) AS currency
        `))
        .first(),
      knex("tax_invoices")
        .where("invoice_type", "platform_customer_fee")
        .modify((builder) => this.applyDateRange(builder, range, "issued_at"))
        .sum({ taxable_amount: "taxable_amount" })
        .sum({ tax_amount: "tax_amount" })
        .sum({ total_amount: "total_amount" })
        .first(),
      knex("tax_credit_notes as cn")
        .join("tax_invoices as ti", "ti.id", "cn.invoice_id")
        .where("ti.invoice_type", "platform_customer_fee")
        .modify((builder) => this.applyDateRange(builder, range, "cn.issued_at"))
        .sum({ taxable_amount: "cn.taxable_amount" })
        .sum({ tax_amount: "cn.tax_amount" })
        .sum({ total_amount: "cn.total_amount" })
        .first(),
    ]);
    return this.composeAdminFinanceSummary(row, customerFeeInvoice, customerFeeCredit);
  }

  composeAdminFinanceSummary(row = {}, customerFeeInvoice = {}, customerFeeCredit = {}) {
    const commissionRevenueAmount = Number(row?.platform_revenue_amount || 0);
    const commissionRevenueTaxAmount = Number(row?.platform_revenue_tax_amount || 0);
    const customerPlatformFeeInvoicedAmount = Number(customerFeeInvoice?.taxable_amount || 0);
    const customerPlatformFeeTaxInvoicedAmount = Number(customerFeeInvoice?.tax_amount || 0);
    const customerPlatformFeeCreditedAmount = Number(customerFeeCredit?.taxable_amount || 0);
    const customerPlatformFeeTaxCreditedAmount = Number(customerFeeCredit?.tax_amount || 0);
    const customerPlatformFeeRevenueAmount = Math.max(
      customerPlatformFeeInvoicedAmount - customerPlatformFeeCreditedAmount,
      0,
    );
    const customerPlatformFeeRevenueTaxAmount = Math.max(
      customerPlatformFeeTaxInvoicedAmount - customerPlatformFeeTaxCreditedAmount,
      0,
    );
    const platformRevenueAmount = commissionRevenueAmount + customerPlatformFeeRevenueAmount;
    const platformRevenueTaxAmount =
      commissionRevenueTaxAmount + customerPlatformFeeRevenueTaxAmount;
    return {
      commissionCount: Number(row?.commission_count || 0),
      sellerGrossAmount: this.money(row?.seller_gross_amount),
      commissionRevenueAmount: this.money(commissionRevenueAmount),
      commissionRevenueTaxAmount: this.money(commissionRevenueTaxAmount),
      customerPlatformFeeInvoicedAmount: this.money(customerPlatformFeeInvoicedAmount),
      customerPlatformFeeTaxInvoicedAmount: this.money(customerPlatformFeeTaxInvoicedAmount),
      customerPlatformFeeCreditedAmount: this.money(customerPlatformFeeCreditedAmount),
      customerPlatformFeeTaxCreditedAmount: this.money(customerPlatformFeeTaxCreditedAmount),
      customerPlatformFeeRevenueAmount: this.money(customerPlatformFeeRevenueAmount),
      customerPlatformFeeRevenueTaxAmount: this.money(customerPlatformFeeRevenueTaxAmount),
      platformRevenueAmount: this.money(platformRevenueAmount),
      platformRevenueTaxAmount: this.money(platformRevenueTaxAmount),
      refundAdjustmentAmount: this.money(row?.refund_adjustment_amount),
      sellerPayableAmount: this.money(row?.seller_payable_amount),
      platformRevenueTotalAmount: this.money(platformRevenueAmount + platformRevenueTaxAmount),
      currency: row?.currency || "INR",
    };
  }

  async getAdminPayoutSummary(range = {}) {
    const rows = await knex("seller_payouts")
      .modify((builder) => this.applyDateRange(builder, range, "created_at"))
      .select("status")
      .count({ count: "*" })
      .sum({ net_amount: "net_amount" })
      .sum({ gross_amount: "total_amount" })
      .groupBy("status");

    return this.normalizeStatusRows(rows, ["pending", "processing", "completed", "failed"]);
  }

  async getAdminDeliverySummary(range = {}) {
    const row = await knex("shipments")
      .modify((builder) => this.applyDateRange(builder, range, "created_at"))
      .select(knex.raw(`
        COUNT(*)::INT AS total_shipments,
        COUNT(*) FILTER (WHERE status IN (${this.bindings(SUCCESS_SHIPMENT_STATUSES)}))::INT AS delivered_shipments,
        COUNT(*) FILTER (WHERE status IN (${this.bindings(FAILED_SHIPMENT_STATUSES)}))::INT AS failed_shipments,
        COUNT(*) FILTER (WHERE status NOT IN (${this.bindings([...SUCCESS_SHIPMENT_STATUSES, ...FAILED_SHIPMENT_STATUSES])}))::INT AS in_progress_shipments
      `, [...SUCCESS_SHIPMENT_STATUSES, ...FAILED_SHIPMENT_STATUSES, ...SUCCESS_SHIPMENT_STATUSES, ...FAILED_SHIPMENT_STATUSES]))
      .first();

    return {
      totalShipments: Number(row?.total_shipments || 0),
      deliveredShipments: Number(row?.delivered_shipments || 0),
      failedShipments: Number(row?.failed_shipments || 0),
      inProgressShipments: Number(row?.in_progress_shipments || 0),
    };
  }

  async getSellerPerformance({ fromDate = null, toDate = null, limit = 10 } = {}) {
    const report = new ReportSalesRepository();
    const items = await report.getItems({ fromDate, toDate });
    const groups = new Map();
    for (const item of items) {
      const id = String(item.seller_id);
      if (!groups.has(id)) groups.set(id, []);
      groups.get(id).push(item);
    }
    const names = await this.getSellerNameMap([...groups.keys()]);
    return [...groups].map(([sellerId, rows]) => {
      const totals = report.summarize(rows);
      const deliveredOrders = new Set(rows.filter(row => DELIVERED_ORDER_STATUSES.includes(row.order_status)).map(row => row.order_id)).size;
      return {
        sellerId, sellerName: names.get(sellerId) || sellerId,
        orderCount: totals.orderCount, deliveredOrders,
        gmvAmount: totals.revenue,
        gstAmount: this.money(rows.reduce((sum, row) => sum + Number(row.tax_amount || 0) * (row.report.grossRevenue > 0 ? row.report.revenue / row.report.grossRevenue : 0), 0)),
        commissionAmount: this.money(rows.reduce((sum, row) => sum + Number(row.platform_fee_amount || 0) * (row.report.grossRevenue > 0 ? row.report.revenue / row.report.grossRevenue : 0), 0)),
        deliveryRate: this.rate(deliveredOrders, totals.orderCount),
      };
    }).sort((a, b) => b.gmvAmount - a.gmvAmount).slice(0, limit === null ? undefined : Number(limit || 10));
  }

  async getReturnSummary({ sellerId = null, fromDate = null, toDate = null } = {}) {
    const filter = {};
    if (sellerId) {
      filter.$or = [
        { sellerId: String(sellerId) },
        { "items.sellerId": String(sellerId) },
      ];
    }

    const createdAt = {};
    if (fromDate) createdAt.$gte = new Date(this.normalizeDateRangeStart(fromDate));
    if (toDate) createdAt.$lte = new Date(this.normalizeDateRangeEnd(toDate));
    if (Object.keys(createdAt).length) {
      filter.createdAt = createdAt;
    }

    const requests = await ReturnModel.find(filter).select("items refund status sellerId").lean();
    const refundFilter = { ...(sellerId ? { $or: [{ sellerId: String(sellerId) }, { "items.sellerId": String(sellerId) }] } : {}) };
    const processed = {};
    if (fromDate) processed.$gte = new Date(rangeStart(fromDate));
    if (toDate) processed.$lte = new Date(rangeEnd(toDate));
    if (Object.keys(processed).length) refundFilter["refund.processedAt"] = processed;
    const refundedRequests = await ReturnModel.find(refundFilter).select("items refund sellerId").lean();
    const sellerShare = (items = []) => {
      if (!sellerId) return 1;
      const total = items.reduce((sum, item) => sum + Number(item.refundAmount || 0), 0);
      const selected = items.filter(item => String(item.sellerId || item.seller_id) === String(sellerId))
        .reduce((sum, item) => sum + Number(item.refundAmount || 0), 0);
      return total > 0 ? selected / total : 0;
    };
    const returnRefundAmount = refundedRequests.reduce((sum, request) => {
      const share = sellerId && String(request.sellerId) === String(sellerId) ? 1 : sellerShare(request.items);
      return sum + Number(request.refund?.refundedAmount || 0) * share;
    }, 0);
    const cancellations = await knex("order_cancellations")
      .where("refund_status", "completed")
      .modify(query => {
        this.applyDateRange(query, { fromDate, toDate }, "completed_at");
        if (sellerId) query.whereRaw("EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(items, '[]'::jsonb)) item WHERE item->>'sellerId' = ? OR item->>'seller_id' = ?)", [String(sellerId), String(sellerId)]);
      })
      .select("items", "refund_amount");
    const cancellationRefundAmount = cancellations.reduce((sum, request) => {
      let items = request.items || [];
      if (typeof items === "string") { try { items = JSON.parse(items); } catch { items = []; } }
      return sum + Number(request.refund_amount || 0) * sellerShare(items);
    }, 0);
    return {
      returnCount: requests.length,
      refundedCount: requests.filter(request => Number(request.refund?.refundedAmount || 0) > 0).length,
      returnRefundAmount: this.money(returnRefundAmount),
      cancellationRefundAmount: this.money(cancellationRefundAmount),
      refundAmount: this.money(returnRefundAmount + cancellationRefundAmount),
    };
  }

  async getSellerNameMap(sellerIds = []) {
    const uniqueIds = Array.from(new Set((sellerIds || []).map((id) => String(id || "")).filter(Boolean)));
    const objectIds = uniqueIds.filter((id) => UserModel.db.base.Types.ObjectId.isValid(id));
    if (!objectIds.length) {
      return new Map();
    }

    const users = await UserModel.find({ _id: { $in: objectIds } })
      .select("email profile sellerProfile")
      .lean();

    return new Map(users.map((user) => {
      const sellerProfile = user.sellerProfile || {};
      const profile = user.profile || {};
      const name =
        sellerProfile.displayName ||
        sellerProfile.businessName ||
        sellerProfile.legalBusinessName ||
        [profile.firstName, profile.lastName].filter(Boolean).join(" ") ||
        user.email ||
        String(user._id);
      return [String(user._id), name];
    }));
  }

  applyDateRange(builder, { fromDate = null, toDate = null } = {}, column = "created_at") {
    if (fromDate) {
      builder.where(column, ">=", this.normalizeDateRangeStart(fromDate));
    }
    if (toDate) {
      builder.where(column, "<=", this.normalizeDateRangeEnd(toDate));
    }
  }

  isDateOnly(value) {
    return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
  }

  normalizeDateRangeStart(value) {
    return rangeStart(value);
  }

  normalizeDateRangeEnd(value) {
    return rangeEnd(value);
  }

  jsonNumberSql(jsonColumn, key) {
    const rawValue = `(COALESCE(${jsonColumn}, '{}'::jsonb)->>'${key}')`;
    return `CASE WHEN ${rawValue} ~ '^-{0,1}[0-9]+(\\.[0-9]+){0,1}$' THEN ${rawValue}::NUMERIC ELSE 0 END`;
  }

  bindings(values = []) {
    return values.map(() => "?").join(",");
  }

  normalizeStatusRows(rows = [], expectedStatuses = []) {
    const byStatus = {};
    let totalCount = 0;
    let totalNetAmount = 0;
    let totalGrossAmount = 0;

    expectedStatuses.forEach((status) => {
      byStatus[status] = { count: 0, netAmount: 0, grossAmount: 0 };
    });

    rows.forEach((row) => {
      const status = row.status || "unknown";
      const item = {
        count: Number(row.count || 0),
        netAmount: this.money(row.net_amount ?? row.amount),
        grossAmount: this.money(row.gross_amount ?? row.amount),
      };
      byStatus[status] = item;
      totalCount += item.count;
      totalNetAmount += item.netAmount;
      totalGrossAmount += item.grossAmount;
    });

    return {
      totalCount,
      totalNetAmount: this.money(totalNetAmount),
      totalGrossAmount: this.money(totalGrossAmount),
      byStatus,
    };
  }

  buildWindow(fromDate, toDate) {
    return {
      fromDate: fromDate || null,
      toDate: toDate || null,
    };
  }

  average(amount, count) {
    const denominator = Number(count || 0);
    if (!denominator) return 0;
    return this.money(Number(amount || 0) / denominator);
  }

  rate(numerator, denominator) {
    const base = Number(denominator || 0);
    if (!base) return 0;
    return Number(((Number(numerator || 0) / base) * 100).toFixed(2));
  }

  money(value) {
    return Number(Number(value || 0).toFixed(2));
  }
}

module.exports = { AnalyticsRepository };
