
 // Vercel Node.js Function
// ADS Empire Marketing System - Meta Graph API Integration
// Read-only API proxy with secure authentication.

const SUPABASE_URL = process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.SUPABASE_ANON_KEY;

const META_ACCESS_TOKEN = process.env.META_ACCESS_TOKEN;
const META_PAGE_ACCESS_TOKEN = process.env.META_PAGE_ACCESS_TOKEN;

const META_AD_ACCOUNT_ID = process.env.META_AD_ACCOUNT_ID;
const META_PAGE_ID = process.env.META_PAGE_ID;

const META_GRAPH_VERSION =
  process.env.META_GRAPH_VERSION || 'v27.0';

const MAX_PAGES = 10;
const MAX_FORMS = 50;
const MAX_LEADS = 2000;

// ==========================================
// META GRAPH API REQUEST
// ==========================================

async function graph(
  path,
  params = {},
  token = META_ACCESS_TOKEN
) {
  const url = new URL(
    `https://graph.facebook.com/${META_GRAPH_VERSION}/${path}`
  );

  for (const [key, value] of Object.entries(params)) {
    url.searchParams.set(key, String(value));
  }

  const response = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`
    },
    signal: AbortSignal.timeout(10000)
  });

  const json = await response.json();

  if (!response.ok || json.error) {
    const error = new Error(
      json.error?.message ||
      `Meta API HTTP ${response.status}`
    );

    error.metaCode = json.error?.code;
    error.metaSubcode = json.error?.error_subcode;

    throw error;
  }

  return json;
}

// ==========================================
// AUTOMATIC PAGINATION
// ==========================================

async function graphAll(
  path,
  params = {},
  token = META_ACCESS_TOKEN,
  maxPages = MAX_PAGES,
  maxRecords = MAX_LEADS
) {
  const records = [];
  const seenCursors = new Set();

  let after = null;
  let hasMore = false;

  for (let page = 0; page < maxPages; page++) {
    const remaining = maxRecords - records.length;

    if (remaining <= 0) break;

    const query = {
      ...params,
      limit: Math.min(
        Number(params.limit) || 100,
        remaining
      )
    };

    if (after) {
      query.after = after;
    }

    const result = await graph(
      path,
      query,
      token
    );

    const rows = result.data || [];

    records.push(...rows.slice(0, remaining));

    hasMore =
      Boolean(result.paging?.next) ||
      rows.length > remaining;

    if (!hasMore) break;

    after = result.paging?.cursors?.after;

    if (!after || seenCursors.has(after)) {
      break;
    }

    seenCursors.add(after);

    if (records.length >= maxRecords) {
      break;
    }
  }

  return {
    data: records,
    has_more: hasMore
  };
}

// ==========================================
// AD ACCOUNT VALIDATION
// ==========================================

function getAdAccount() {
  const id = String(
    META_AD_ACCOUNT_ID || ''
  ).trim().replace(/^act_/, '');

  if (!/^\d+$/.test(id)) {
    return null;
  }

  return `act_${id}`;
}

// ==========================================
// MAIN VERCEL API HANDLER
// ==========================================

export default async function handler(req, res) {
  res.setHeader(
    'Cache-Control',
    'private, no-store'
  );

  res.setHeader(
    'X-Content-Type-Options',
    'nosniff'
  );

  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');

    return res.status(405).json({
      error: 'Method not allowed.'
    });
  }

  if (
    !SUPABASE_URL ||
    !SUPABASE_ANON_KEY ||
    !META_ACCESS_TOKEN
  ) {
    return res.status(503).json({
      error: 'Server integration is not configured.'
    });
  }

  // ========================================
  // SUPABASE SESSION AUTHENTICATION
  // ========================================

  const jwt = /^Bearer (.+)$/i.exec(
    req.headers.authorization || ''
  )?.[1];

  if (!jwt) {
    return res.status(401).json({
      error: 'Sign in required.'
    });
  }

  try {
    const authResponse = await fetch(
      `${SUPABASE_URL}/auth/v1/user`,
      {
        headers: {
          apikey: SUPABASE_ANON_KEY,
          Authorization: `Bearer ${jwt}`
        },
        signal: AbortSignal.timeout(10000)
      }
    );

    if (!authResponse.ok) {
      return res.status(401).json({
        error: 'Invalid or expired session.'
      });
    }

    const user = await authResponse.json();

    if (!user.id) {
      return res.status(401).json({
        error: 'Invalid session.'
      });
    }

    // ======================================
    // AUTHORIZED EMAIL ACCESS CONTROL
    // ======================================

    const allowed = (
      process.env.META_ALLOWED_EMAILS || ''
    )
      .split(',')
      .map(email => email.trim().toLowerCase())
      .filter(Boolean);

    if (!allowed.length) {
      return res.status(503).json({
        error: 'META_ALLOWED_EMAILS must be configured.'
      });
    }

    if (
      !allowed.includes(
        (user.email || '').toLowerCase()
      )
    ) {
      return res.status(403).json({
        error: 'Not authorized for Meta reporting.'
      });
    }

    const type = req.query.type;

    // ======================================
    // META CAMPAIGNS
    // ======================================

    if (type === 'campaigns') {
      const account = getAdAccount();

      if (!account) {
        return res.status(503).json({
          error: 'META_AD_ACCOUNT_ID is missing or invalid.'
        });
      }

      const result = await graphAll(
        `${account}/campaigns`,
        {
          fields: 'id,name,objective,effective_status',
          limit: 100
        }
      );

      return res.status(200).json({
        data: result.data,
        paging: {
          has_more: result.has_more
        }
      });
    }

    // ======================================
    // META ADS INSIGHTS
    // ======================================

    if (type === 'insights') {
      const account = getAdAccount();

      if (!account) {
        return res.status(503).json({
          error: 'META_AD_ACCOUNT_ID is missing or invalid.'
        });
      }

      const result = await graphAll(
        `${account}/insights`,
        {
          fields:
            'campaign_id,campaign_name,spend,impressions,clicks',
          level: 'campaign',
          date_preset: 'last_30d',
          limit: 100
        }
      );

      return res.status(200).json({
        data: result.data,
        paging: {
          has_more: result.has_more
        }
      });
    }

    // ======================================
    // FACEBOOK LEAD FORMS AND CUSTOMER LEADS
    // ======================================

    if (type === 'leads') {
      const pageId = String(
        META_PAGE_ID || ''
      ).trim();

      if (!/^\d+$/.test(pageId)) {
        return res.status(503).json({
          error: 'META_PAGE_ID is missing or invalid.'
        });
      }

      // Prefer a dedicated Page token when configured.
      const leadToken =
        META_PAGE_ACCESS_TOKEN ||
        META_ACCESS_TOKEN;

      // Verify that the configured Page ID is accessible.
      let page;

      try {
        page = await graph(
          pageId,
          {
            fields: 'id,name'
          },
          leadToken
        );
      } catch (error) {
        throw new Error(
          `Facebook Page verification failed: ${error.message}`
        );
      }

      // Retrieve Facebook Instant Forms.
      let forms;

      try {
        forms = await graphAll(
          `${pageId}/leadgen_forms`,
          {
            fields: 'id,name,status',
            limit: 50
          },
          leadToken,
          MAX_PAGES,
          MAX_FORMS
        );
      } catch (error) {
        throw new Error(
          `Lead form retrieval failed: ${error.message}`
        );
      }

      const leads = [];
      const seenIds = new Set();
      const warnings = [];

      let hasMore = forms.has_more;

      // Retrieve customer submissions from each form.
      for (const form of forms.data) {
        if (leads.length >= MAX_LEADS) {
          hasMore = true;
          break;
        }

        try {
          const result = await graphAll(
            `${form.id}/leads`,
            {
              fields: 'id,created_time,field_data',
              limit: 100
            },
            leadToken,
            MAX_PAGES,
            MAX_LEADS - leads.length
          );

          if (result.has_more) {
            hasMore = true;
          }

          for (const lead of result.data) {
            if (!lead.id || seenIds.has(lead.id)) {
              continue;
            }

            seenIds.add(lead.id);

            leads.push({
              ...lead,
              form_id: form.id,
              form_name: form.name,
              page_id: pageId
            });
          }
        } catch (error) {
          hasMore = true;

          warnings.push({
            form_id: form.id,
            form_name: form.name,
            error: error.message
          });
        }
      }

      // Do not report a successful empty result when
      // every form request has failed.
      if (
        forms.data.length > 0 &&
        warnings.length === forms.data.length
      ) {
        return res.status(502).json({
          error: 'Unable to retrieve customer leads.',
          warnings
        });
      }

      // Display newest inquiries first.
      leads.sort(
        (a, b) =>
          new Date(b.created_time) -
          new Date(a.created_time)
      );

      return res.status(200).json({
        data: leads,

        paging: {
          has_more: hasMore
        },

        summary: {
          page_id: page.id,
          page_name: page.name,
          forms_retrieved: forms.data.length,
          leads_retrieved: leads.length
        },

        partial: hasMore || warnings.length > 0,

        warnings,

        note: 'Read-only Meta lead retrieval.'
      });
    }

    // ======================================
    // INVALID REQUEST
    // ======================================

    return res.status(400).json({
      error: 'Invalid request type.'
    });

  } catch (error) {
    console.error(
      'Meta integration error:',
      error.name,
      error.metaCode || ''
    );

    return res.status(502).json({
      error: error.message || 'Meta API request failed.'
    });
  }
}
