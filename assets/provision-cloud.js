(() => {
  'use strict';
  const scriptURL = new URL(document.currentScript.src);
  const landing = new URL('../', scriptURL);
  const config = window.PROVISION_CLOUD_CONFIG || {};
  let endpoint;
  try { endpoint = new URL(config.url); } catch {}

  function isPublicKey(key) {
    if (typeof key !== 'string') return false;
    if (/^sb_publishable_[A-Za-z0-9_-]+$/.test(key)) return true;
    try {
      const parts = key.split('.');
      return parts.length === 3 &&
        JSON.parse(atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'))).role === 'anon';
    } catch { return false; }
  }

  const configured = Boolean(endpoint && endpoint.protocol === 'https:' &&
    !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash &&
    isPublicKey(config.publicKey));
  const storageKey = 'provision-auth:' + landing.pathname + ':' + (endpoint?.href || '');
  const returnKey = storageKey + ':return';
  let sdkPromise, client, starting, user = null, revision = 0;

  function report(message, status) {
    return Object.assign(new Error(message), { status });
  }

  function publish(next) {
    if (user?.id === next?.id && user?.name === next?.name && user?.email === next?.email) return;
    user = next;
    window.dispatchEvent(new CustomEvent('provision-auth-change', { detail: next }));
  }

  // Keep the model's original view and project across Google's redirect. The
  // actual OAuth callback is always the exact allow-listed Pages directory.
  function returnToModel() {
    const saved = sessionStorage.getItem(returnKey);
    sessionStorage.removeItem(returnKey);
    let dest = landing;
    if (saved) {
      try {
        const previous = new URL(saved);
        if (previous.origin === landing.origin &&
            [landing.pathname, landing.pathname + 'index.html'].includes(previous.pathname)) dest = previous;
      } catch {}
    }
    history.replaceState(history.state, '', dest.href);
  }

  function takeCallback() {
    if (!configured || landing.origin !== location.origin) return null;
    const url = new URL(location.href);
    const hash = new URLSearchParams(url.hash.slice(1));
    const code = url.searchParams.get('code');
    const error = url.searchParams.get('error') || hash.get('error');
    if (!code && !error && !hash.has('access_token')) return null;
    const pending = sessionStorage.getItem(returnKey);
    returnToModel();
    return pending && code && !error ? { code } : { error: true };
  }
  // Restore view/p before the viewer interprets its initial camera and project.
  let callback = takeCallback();

  // Scope sessions to this tab. ProVision needs only Supabase tokens after Google login.
  const authStorage = {
    getItem: key => sessionStorage.getItem(key),
    removeItem: key => sessionStorage.removeItem(key),
    setItem(key, value) {
      if (key === storageKey) {
        const session = JSON.parse(value);
        delete session.provider_token;
        delete session.provider_refresh_token;
        value = JSON.stringify(session);
      }
      sessionStorage.setItem(key, value);
    }
  };

  function loadSDK() {
    if (!sdkPromise) {
      sdkPromise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        // Official @supabase/supabase-js 2.120.0, bundled with the viewer.
        script.src = new URL('provision-supabase.js', scriptURL).href;
        script.onload = () => resolve(window.supabase);
        script.onerror = () => reject(report('Не удалось загрузить модуль входа через Google.', 0));
        document.head.append(script);
      }).catch(error => { sdkPromise = null; throw error; });
    }
    return sdkPromise;
  }

  async function getClient() {
    if (!configured) throw report('Для этого вьюера ещё не настроен вход через Google.', 503);
    const sdk = await loadSDK();
    if (!client) {
      client = sdk.createClient(endpoint.href, config.publicKey, { auth: {
        flowType: 'pkce', detectSessionInUrl: false, persistSession: true,
        autoRefreshToken: true, storage: authStorage, storageKey
      } });
      client.auth.onAuthStateChange((event, session) => {
        if (event === 'SIGNED_OUT') {
          revision++;
          publish(null);
        } else if (!starting && session && (event === 'SIGNED_IN' || event === 'USER_UPDATED')) {
          // GoTrue holds its auth lock while notifying listeners.
          setTimeout(() => verifyUser(client).catch(() => {}), 0);
        }
      });
    }
    return client;
  }

  async function verifyUser(api) {
    const request = ++revision;
    const { data, error } = await api.auth.getUser();
    if (request !== revision) return user;
    if (error) {
      publish(null);
      throw error;
    }
    const account = data.user;
    if (!account?.id) throw report('Не удалось подтвердить аккаунт Google.', 401);
    const name = account.user_metadata?.full_name || account.user_metadata?.name ||
      account.email?.split('@')[0] || 'Участник';
    publish(Object.freeze({ id: account.id, name, email: account.email || '' }));
    return user;
  }

  async function initialize() {
    if (!configured) return null;
    const incoming = callback;
    callback = null;
    if (incoming?.error) throw report('Вход через Google не завершён. Попробуйте войти ещё раз.', 401);
    const api = await getClient();
    if (incoming) {
      const exchange = await api.auth.exchangeCodeForSession(incoming.code);
      if (exchange.error) throw exchange.error;
    }
    const { data, error: sessionError } = await api.auth.getSession();
    if (sessionError) throw sessionError;
    if (!data.session) { publish(null); return null; }
    return verifyUser(api);
  }

  function start() {
    if (!starting) starting = initialize().finally(() => { starting = null; });
    return starting;
  }

  async function signIn() {
    if (!window.isSecureContext || !window.crypto?.subtle) {
      throw report('Для входа через Google откройте вьюер по HTTPS.', 400);
    }
    const api = await getClient();
    sessionStorage.setItem(returnKey, location.href);
    try {
      const { error } = await api.auth.signInWithOAuth({
        provider: 'google',
        options: { redirectTo: landing.href, scopes: 'openid email profile', queryParams: { prompt: 'select_account' } }
      });
      if (error) throw error;
    } catch (error) {
      sessionStorage.removeItem(returnKey);
      throw error;
    }
  }

  async function signOut() {
    const api = await getClient();
    const { error } = await api.auth.signOut({ scope: 'local' });
    if (error) throw error;
    revision++;
    publish(null);
  }

  async function rpc(name, args) {
    if (!user) throw report('Войдите через Google, чтобы открыть совместный проект.', 401);
    const api = await getClient();
    const { data, error, status } = await api.rpc(name, args);
    if (error) throw report(error.message, status);
    return data;
  }

  window.ProVisionCloud = Object.freeze({
    configured, start, signIn, signOut, getUser: () => user,
    pbr: (project, op, since) => rpc('provision_pbr', {p_project: project, p_op: op, p_since: since}),
    async putPbrAsset(project, id, file) {
      if (!user) throw report('Войдите через Google.',401);
      const {error} = await (await getClient()).storage.from('provision-pbr')
        .upload(project + '/' + id, file, {contentType:file.type, upsert:false});
      if (error) throw report(error.message,error.statusCode || 500);
    },
    async getPbrAsset(project, id) {
      if (!user) throw report('Войдите через Google.',401);
      const {data,error} = await (await getClient()).storage.from('provision-pbr').download(project + '/' + id);
      if (error) throw report(error.message,error.statusCode || 500);
      return data;
    },
    access: project => rpc('provision_access', { p_project: project }),
    members: (project, action='list', email=null) => rpc('provision_members', {
      p_project: project, p_action: action, p_email: email
    }),
    state: (project, since = -1) => rpc('provision_state', { p_project: project, p_since: since }),
    action: (project, action) => rpc('provision_action', { p_project: project, p_action: action })
  });
})();
