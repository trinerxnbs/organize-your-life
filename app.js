const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

const storage = {
  get(key, fallback) {
    try { return JSON.parse(localStorage.getItem(key)) ?? fallback; }
    catch { return fallback; }
  },
  set(key, value) { localStorage.setItem(key, JSON.stringify(value)); }
};

let appLoginMode = "register";
const supabaseConfig = window.ORGANIZE_YOUR_LIFE_SUPABASE;
const supabaseClient = supabaseConfig && window.supabase
  ? window.supabase.createClient(supabaseConfig.url, supabaseConfig.publishableKey)
  : null;

function showApp() {
  $("#app-login").hidden = true;
  $("#app-shell").hidden = false;
  if (supabaseClient) {
    supabaseClient.auth.getUser().then(({ data }) => {
      const account = data.user;
      if (account) {
        currentUserId = account.id;
        events = storage.get(`oyl-events:${account.id}`, {});
        $("#account-name-label").textContent =
          account?.user_metadata?.display_name ||
          account?.user_metadata?.username ||
          account?.email ||
          "";
        refreshSharedCalendar();
        refreshEventParticipants();
        startNotificationTracking();
        renderCalendar();
      }
    });
  }
}

function showLogin() {
  $("#app-login").hidden = false;
  $("#app-shell").hidden = true;
}

function setLoginMode(mode) {
  appLoginMode = mode;
  const isLogin = mode === "login";
  $("#login-title").textContent = isLogin ? "Zaloguj się" : "Utwórz konto lokalne";
  $("#login-copy").textContent = isLogin
    ? "Wpisz dane konta utworzonego w projekcie Supabase."
    : "Konto zostanie utworzone w projekcie Supabase.";
  $("#login-submit").textContent = isLogin ? "Zaloguj się" : "Załóż konto";
  $("#login-mode-toggle").textContent = isLogin
    ? "Nie mam konta — utwórz lokalne"
    : "Mam już konto — zaloguj się";
  $("#account-name").placeholder = isLogin ? "Nazwa użytkownika" : "Nazwa użytkownika";
  $("#account-name").type = "text";
  $("#account-password").autocomplete = isLogin ? "current-password" : "new-password";
  $("#login-status").textContent = "";
}

async function initAppAuth() {
  if (!supabaseClient) {
    $("#login-status").textContent = "Nie udało się załadować konfiguracji Supabase.";
    showLogin();
    return;
  }
  setLoginMode("login");
  const { data } = await supabaseClient.auth.getSession();
  if (data.session) showApp();
  else showLogin();
}

$("#login-mode-toggle").addEventListener("click", () => {
  setLoginMode(appLoginMode === "login" ? "register" : "login");
});

$("#app-login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!supabaseClient) {
    $("#login-status").textContent = "Nie udało się załadować konfiguracji Supabase.";
    return;
  }

  const username = $("#account-name").value.trim();
  const password = $("#account-password").value;
  if (!username || password.length < 8) {
    $("#login-status").textContent = appLoginMode === "register"
      ? "Podaj nazwę użytkownika i hasło o długości co najmniej 8 znaków."
      : "Podaj nazwę użytkownika i hasło o długości co najmniej 8 znaków.";
    return;
  }
  const safeUsername = username
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 55);
  if (!safeUsername) {
    $("#login-status").textContent = "Nazwa użytkownika musi zawierać literę lub cyfrę.";
    return;
  }

  $("#login-submit").disabled = true;
  try {
    if (appLoginMode === "register") {
      const syntheticEmail = `${safeUsername}@example.com`;
      const { error } = await supabaseClient.auth.signUp({
        email: syntheticEmail,
        password,
        options: { data: { username: safeUsername, display_name: username } }
      });
      if (error) throw error;
      const { data } = await supabaseClient.auth.getSession();
      if (data.session) {
        $("#app-login-form").reset();
        showApp();
      } else {
        $("#login-status").textContent =
          "Konto zostało utworzone, ale wymaga potwierdzenia lub brak sesji. W Supabase: Authentication → Providers → Email wyłącz Confirm email, a następnie zaloguj się nazwą użytkownika.";
        setLoginMode("login");
      }
    } else {
      const { data: resolvedEmail, error: lookupError } =
        await supabaseClient.rpc("lookup_email_for_username", { p_username: username });
      if (lookupError) throw lookupError;
      if (!resolvedEmail) {
        $("#login-status").textContent = "Nieprawidłowa nazwa użytkownika lub hasło.";
        return;
      }
      const email = resolvedEmail;
      const { error } = await supabaseClient.auth.signInWithPassword({ email, password });
      if (error) throw error;
      $("#app-login-form").reset();
      showApp();
    }
  } catch (error) {
    $("#login-status").textContent = error.message || "Nie udało się przetworzyć logowania.";
  } finally {
    $("#login-submit").disabled = false;
  }
});

const today = new Date();
let calendarDate = new Date(today.getFullYear(), today.getMonth(), 1);
let selectedDate = dateKey(today);
let events = storage.get("oyl-events", {});
let currentUserId = null;
let sharedEvents = [];
let notificationChannel = null;
let notificationRefreshTimer = null;

async function refreshSharedCalendar() {
  if (!supabaseClient) return;
  const { data, error } = await supabaseClient.rpc("get_visible_calendar_events");
  if (!error) {
    sharedEvents = data || [];
    updateCalendarInviteBadge();
    renderCalendar();
  }
}

function notificationStorageKey(type) {
  return `oyl-notifications:${currentUserId}:${type}`;
}

function setNotificationBadge(id, count, label) {
  const badge = $(`#${id}`);
  if (!badge) return;
  badge.hidden = count < 1;
  badge.textContent = count > 99 ? "99+" : String(count);
  if (count > 0) {
    badge.setAttribute("aria-label", `${count} ${label}`);
    badge.title = `${count} ${label}`;
  }
}

function updateCalendarInviteBadge() {
  const readIds = new Set(storage.get(notificationStorageKey("read-events"), []));
  const unreadCount = sharedEvents.filter((event) => !event.is_owner && !readIds.has(event.id)).length;
  setNotificationBadge("calendar-notification-badge", unreadCount, "nowych zaproszeń do wydarzeń");
}

function markCalendarInvitesRead() {
  const readIds = new Set(storage.get(notificationStorageKey("read-events"), []));
  sharedEvents.filter((event) => !event.is_owner).forEach((event) => readIds.add(event.id));
  storage.set(notificationStorageKey("read-events"), [...readIds].slice(-1000));
  updateCalendarInviteBadge();
}

function messageIsAfter(message, marker) {
  if (!marker) return true;
  const messageTime = message.created_at || "";
  const markerTime = marker.created_at || "";
  return messageTime > markerTime || (messageTime === markerTime && message.id > marker.id);
}

function markFriendMessagesRead(friendId, messages) {
  const incoming = messages.filter((message) =>
    message.sender_id === friendId && message.receiver_id === currentUserId
  );
  if (!incoming.length) return;
  const latest = incoming.reduce((newest, message) => messageIsAfter(message, newest) ? message : newest, null);
  const markers = storage.get(notificationStorageKey("read-messages"), {});
  if (messageIsAfter(latest, markers[friendId])) {
    markers[friendId] = { created_at: latest.created_at, id: latest.id };
    storage.set(notificationStorageKey("read-messages"), markers);
  }
}

async function refreshUnreadMessageBadge() {
  if (!supabaseClient || !currentUserId) return;
  const { data, error } = await supabaseClient
    .from("direct_messages")
    .select("id,sender_id,created_at,expires_at")
    .eq("receiver_id", currentUserId)
    .order("created_at", { ascending: true });
  if (error) return;
  const messages = (data || []).filter((message) =>
    !message.expires_at || new Date(message.expires_at).getTime() > Date.now()
  );
  if (activeFriendChat) markFriendMessagesRead(activeFriendChat.id, messages);
  const markers = storage.get(notificationStorageKey("read-messages"), {});
  const unreadCount = messages.filter((message) =>
    message.sender_id !== currentUserId && messageIsAfter(message, markers[message.sender_id])
  ).length;
  setNotificationBadge("friends-notification-badge", unreadCount, "nieprzeczytanych wiadomości");
}

function startNotificationTracking() {
  if (!supabaseClient || !currentUserId) return;
  if (notificationChannel) supabaseClient.removeChannel(notificationChannel);
  clearInterval(notificationRefreshTimer);
  refreshUnreadMessageBadge();
  updateCalendarInviteBadge();
  notificationChannel = supabaseClient
    .channel(`notifications:${currentUserId}`)
    .on("postgres_changes", {
      event: "INSERT",
      schema: "public",
      table: "direct_messages",
      filter: `receiver_id=eq.${currentUserId}`
    }, (payload) => {
      if (activeFriendChat?.id === payload.new.sender_id) {
        loadFriendChatMessages();
      } else {
        refreshUnreadMessageBadge();
      }
    })
    .on("postgres_changes", {
      event: "INSERT",
      schema: "public",
      table: "calendar_event_shares",
      filter: `user_id=eq.${currentUserId}`
    }, () => refreshSharedCalendar())
    .subscribe();
  notificationRefreshTimer = setInterval(() => {
    refreshUnreadMessageBadge();
    refreshSharedCalendar();
  }, 60000);
}

function stopNotificationTracking() {
  clearInterval(notificationRefreshTimer);
  notificationRefreshTimer = null;
  clearInterval(friendChatTimer);
  friendChatTimer = null;
  activeFriendChat = null;
  if (friendChatChannel) {
    supabaseClient.removeChannel(friendChatChannel);
    friendChatChannel = null;
  }
  if (notificationChannel) {
    supabaseClient.removeChannel(notificationChannel);
    notificationChannel = null;
  }
}

async function refreshEventParticipants() {
  if (!supabaseClient) return;
  const { data } = await supabaseClient.rpc("get_my_friendships");
  const options = $("#event-participant-options");
  options.replaceChildren();
  (data || []).filter((friend) => friend.status === "accepted").forEach((friend) => {
    const label = document.createElement("label");
    label.className = "participant-option";
    label.innerHTML = `<input type="checkbox" value=""> <span></span>`;
    label.querySelector("input").value = friend.other_user_id;
    label.querySelector("span").textContent = friend.username;
    options.appendChild(label);
  });
  updateParticipantToggle();
}

function updateParticipantToggle() {
  const checked = [...document.querySelectorAll("#event-participant-options input:checked")];
  const status = $("#participant-picker-toggle .participant-toggle-status");
  status.textContent = checked.length ? String(checked.length) : "";
}

$("#participant-picker-toggle").addEventListener("click", () => {
  const menu = $("#participant-picker-menu");
  menu.hidden = !menu.hidden;
  $("#participant-picker-toggle").setAttribute("aria-expanded", String(!menu.hidden));
  if (!menu.hidden) $("#participant-search").focus();
});

$("#participant-search").addEventListener("input", (event) => {
  const query = event.target.value.trim().toLowerCase();
  document.querySelectorAll(".participant-option").forEach((option) => {
    option.hidden = !option.textContent.toLowerCase().includes(query);
  });
});

$("#event-participant-options").addEventListener("change", updateParticipantToggle);

document.addEventListener("click", (event) => {
  if (!$("#event-participant-picker").contains(event.target)) {
    $("#participant-picker-menu").hidden = true;
    $("#participant-picker-toggle").setAttribute("aria-expanded", "false");
  }
});

function dateKey(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function parseKey(key) {
  const [year, month, day] = key.split("-").map(Number);
  return new Date(year, month - 1, day);
}

function formatPolishDate(date) {
  return date.toLocaleDateString("pl-PL", { weekday: "long", day: "numeric", month: "long" });
}

$("#today-pill").textContent = today.toLocaleDateString("pl-PL", { weekday: "long", day: "numeric", month: "long" });

function renderCalendar() {
  const monthName = calendarDate.toLocaleDateString("pl-PL", { month: "long", year: "numeric" });
  $("#calendar-month").textContent = monthName.charAt(0).toUpperCase() + monthName.slice(1);

  const year = calendarDate.getFullYear();
  const month = calendarDate.getMonth();
  const gridStart = new Date(year, month, 1 - ((new Date(year, month, 1).getDay() + 6) % 7));
  const grid = $("#calendar-grid");
  grid.replaceChildren();

  for (let i = 0; i < 42; i++) {
    const date = new Date(gridStart);
    date.setDate(gridStart.getDate() + i);
    const key = dateKey(date);
    const day = document.createElement("button");
    day.type = "button";
    day.className = "calendar-day";
    if (date.getMonth() !== month) day.classList.add("outside");
    if (key === dateKey(today)) day.classList.add("today");
    if (key === selectedDate) day.classList.add("selected");
    day.dataset.date = key;
    day.innerHTML = `<span class="day-number">${date.getDate()}</span>`;
    const visibleEvents = [
      ...(events[key] || []).map((title) => ({ title })),
      ...sharedEvents.filter((event) => event.event_date === key).map((event) => ({
        title: event.title,
        owner: event.is_owner ? "" : event.owner_username,
        isOwner: event.is_owner
      }))
    ].filter((event, index, all) =>
      all.findIndex((other) =>
        other.title === event.title &&
        (other.owner || "") === (event.owner || "")
      ) === index
    ).slice(0, 2);
    visibleEvents.forEach((event) => {
      const dot = document.createElement("span");
      dot.className = "event-dot";
      dot.textContent = event.isOwner === false ? `${event.title} · ${event.owner}` : event.title;
      day.appendChild(dot);
    });
    day.addEventListener("click", () => selectDate(key));
    grid.appendChild(day);
  }
  renderSelectedDate();
}

function selectDate(key) {
  selectedDate = key;
  const date = parseKey(key);
  if (date.getMonth() !== calendarDate.getMonth() || date.getFullYear() !== calendarDate.getFullYear()) {
    calendarDate = new Date(date.getFullYear(), date.getMonth(), 1);
  }
  renderCalendar();
}

function renderSelectedDate() {
  $("#selected-date").textContent = formatPolishDate(parseKey(selectedDate));
  const list = $("#event-list");
  list.replaceChildren();
  const dayEvents = [
    ...(events[selectedDate] || []).map((title) => ({ title, local: true })),
    ...sharedEvents.filter((event) => event.event_date === selectedDate).map((event) => ({
      id: event.id,
      title: event.title,
      owner: event.is_owner ? "" : event.owner_username,
      isOwner: event.is_owner,
      shared: true
    }))
  ].filter((event, index, all) =>
    all.findIndex((other) =>
      other.title === event.title &&
      (other.owner || "") === (event.owner || "")
    ) === index
  );
  if (!dayEvents.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "Brak wydarzeń";
    list.appendChild(empty);
    return;
  }
  dayEvents.forEach((event, index) => {
    const item = document.createElement("div");
    item.className = "event-item";
    item.innerHTML = `<span></span>`;
    item.querySelector("span").textContent =
      event.shared && !event.isOwner ? `${event.title} · od ${event.owner}` : event.title;
    if (event.local || (event.shared && event.isOwner)) {
      const deleteButton = document.createElement("button");
      deleteButton.type = "button";
      deleteButton.setAttribute("aria-label", "Usuń wydarzenie");
      deleteButton.textContent = "×";
      deleteButton.addEventListener("click", async () => {
        if (event.shared) {
          await supabaseClient.rpc("delete_calendar_event", { p_event_id: event.id });
          await refreshSharedCalendar();
        } else {
          const localIndex = events[selectedDate].findIndex((title) => title === event.title);
          if (localIndex >= 0) events[selectedDate].splice(localIndex, 1);
          if (!events[selectedDate].length) delete events[selectedDate];
          storage.set(currentUserId ? `oyl-events:${currentUserId}` : "oyl-events", events);
          renderCalendar();
        }
      });
      item.appendChild(deleteButton);
    } else if (event.shared) {
      const deleteButton = document.createElement("button");
      deleteButton.type = "button";
      deleteButton.setAttribute("aria-label", "Usuń wydarzenie tylko u siebie");
      deleteButton.title = "Usuń tylko u siebie";
      deleteButton.textContent = "×";
      deleteButton.addEventListener("click", async () => {
        deleteButton.disabled = true;
        $("#event-status").textContent = "";
        let { error } = await supabaseClient.rpc("remove_calendar_event_share", { p_event_id: event.id });
        if (error) {
          const fallback = await supabaseClient
            .from("calendar_event_shares")
            .delete()
            .eq("event_id", event.id)
            .eq("user_id", currentUserId);
          error = fallback.error;
        }
        if (error) {
          $("#event-status").textContent = `Nie udało się usunąć wydarzenia: ${error.message}`;
          deleteButton.disabled = false;
          return;
        }
        await refreshSharedCalendar();
        renderSelectedDate();
      });
      item.appendChild(deleteButton);
    }
    list.appendChild(item);
  });
}

$("#prev-month").addEventListener("click", () => {
  calendarDate = new Date(calendarDate.getFullYear(), calendarDate.getMonth() - 1, 1);
  renderCalendar();
});
$("#next-month").addEventListener("click", () => {
  calendarDate = new Date(calendarDate.getFullYear(), calendarDate.getMonth() + 1, 1);
  renderCalendar();
});
$("#today-button").addEventListener("click", () => {
  calendarDate = new Date(today.getFullYear(), today.getMonth(), 1);
  selectedDate = dateKey(today);
  renderCalendar();
});
$("#event-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const input = $("#event-title");
  const title = input.value.trim();
  if (!title) return;
  events[selectedDate] = [...(events[selectedDate] || []), title];
  storage.set(currentUserId ? `oyl-events:${currentUserId}` : "oyl-events", events);
  const participantIds = [...document.querySelectorAll("#event-participant-options input:checked")]
    .map((checkbox) => checkbox.value)
    .filter(Boolean);
  if (supabaseClient && participantIds.length) {
    await supabaseClient.rpc("create_calendar_event", {
      p_event_date: selectedDate,
      p_title: title,
      p_participant_ids: participantIds
    });
  }
  input.value = "";
  document.querySelectorAll("#event-participant-options input").forEach((checkbox) => {
    checkbox.checked = false;
  });
  $("#participant-search").value = "";
  document.querySelectorAll(".participant-option").forEach((option) => { option.hidden = false; });
  updateParticipantToggle();
  await refreshSharedCalendar();
});

let notes = storage.get("oyl-notes", []);
let activeNoteId = null;
let saveTimer;

function ensureNote() {
  if (!notes.length) {
    notes = [{ id: String(Date.now()), title: "Witaj!", body: "Tutaj możesz zapisować swoje myśli i pomysły.", updated: Date.now() }];
    storage.set("oyl-notes", notes);
  }
  if (!notes.some((note) => note.id === activeNoteId)) activeNoteId = notes[0].id;
}

function renderNotes() {
  ensureNote();
  const list = $("#notes-list");
  list.replaceChildren();
  notes.forEach((note) => {
    const item = document.createElement("div");
    item.className = `note-list-item${note.id === activeNoteId ? " active" : ""}`;
    item.innerHTML = `<strong></strong><small></small>`;
    item.querySelector("strong").textContent = note.title || "Bez tytułu";
    item.querySelector("small").textContent = new Date(note.updated).toLocaleDateString("pl-PL");
    item.addEventListener("click", () => {
      activeNoteId = note.id;
      renderNotes();
    });
    list.appendChild(item);
  });
  const note = notes.find((item) => item.id === activeNoteId);
  $("#note-title").value = note.title;
  $("#note-body").value = note.body;
}

function saveActiveNote() {
  const note = notes.find((item) => item.id === activeNoteId);
  if (!note) return;
  note.title = $("#note-title").value;
  note.body = $("#note-body").value;
  note.updated = Date.now();
  storage.set("oyl-notes", notes);
  $("#save-status").textContent = "Zapisane lokalnie";
  renderNotesListOnly();
}

function renderNotesListOnly() {
  const list = $("#notes-list");
  list.replaceChildren();
  notes.forEach((note) => {
    const item = document.createElement("div");
    item.className = `note-list-item${note.id === activeNoteId ? " active" : ""}`;
    item.innerHTML = `<strong></strong><small></small>`;
    item.querySelector("strong").textContent = note.title || "Bez tytułu";
    item.querySelector("small").textContent = new Date(note.updated).toLocaleDateString("pl-PL");
    item.addEventListener("click", () => { activeNoteId = note.id; renderNotes(); });
    list.appendChild(item);
  });
}

function scheduleSave() {
  $("#save-status").textContent = "Zapisywanie...";
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveActiveNote, 350);
}

$("#new-note").addEventListener("click", () => {
  const note = { id: String(Date.now()), title: "Nowa notatka", body: "", updated: Date.now() };
  notes.unshift(note);
  activeNoteId = note.id;
  storage.set("oyl-notes", notes);
  renderNotes();
  $("#note-title").select();
});
$("#note-title").addEventListener("input", scheduleSave);
$("#note-body").addEventListener("input", scheduleSave);

let links = storage.get("oyl-links", []);
let linkFolders = storage.get("oyl-link-folders", []);
const allLinkFoldersValue = "__all__";

function normalizedUrl(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.href : "";
  } catch { return ""; }
}

function renderLinkFolderControls() {
  const addFolderSelect = $("#link-folder");
  const filterSelect = $("#link-folder-filter");
  const selectedFolder = addFolderSelect.value;
  const selectedFilter = filterSelect.options.length ? filterSelect.value : allLinkFoldersValue;
  addFolderSelect.replaceChildren();
  filterSelect.replaceChildren();

  const unfiledOption = document.createElement("option");
  unfiledOption.value = "";
  unfiledOption.textContent = "Bez katalogu";
  addFolderSelect.appendChild(unfiledOption);

  const allOption = document.createElement("option");
  allOption.value = allLinkFoldersValue;
  allOption.textContent = "Wszystkie katalogi";
  filterSelect.appendChild(allOption);

  const unfiledFilterOption = document.createElement("option");
  unfiledFilterOption.value = "";
  unfiledFilterOption.textContent = "Bez katalogu";
  filterSelect.appendChild(unfiledFilterOption);

  linkFolders.forEach((folder) => {
    const addOption = document.createElement("option");
    addOption.value = folder.id;
    addOption.textContent = folder.name;
    addFolderSelect.appendChild(addOption);

    const filterOption = document.createElement("option");
    filterOption.value = folder.id;
    filterOption.textContent = folder.name;
    filterSelect.appendChild(filterOption);
  });

  addFolderSelect.value = linkFolders.some((folder) => folder.id === selectedFolder) ? selectedFolder : "";
  filterSelect.value = selectedFilter === "" || selectedFilter === allLinkFoldersValue
    || linkFolders.some((folder) => folder.id === selectedFilter)
    ? selectedFilter
    : allLinkFoldersValue;
}

function renderLinks() {
  renderLinkFolderControls();
  const grid = $("#links-grid");
  grid.replaceChildren();
  const selectedFolder = $("#link-folder-filter").value;
  const visibleLinks = links
    .map((link, index) => ({ link, index }))
    .filter(({ link }) => selectedFolder === allLinkFoldersValue
      || (link.folderId || "") === selectedFolder);
  if (!visibleLinks.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = links.length
      ? "W tym katalogu nie ma jeszcze linków."
      : "Nie masz jeszcze zapisanych linków.";
    grid.appendChild(empty);
    return;
  }
  visibleLinks.forEach(({ link, index }) => {
    const card = document.createElement("article");
    card.className = "link-card";
    card.innerHTML = `<a></a><span></span><span class="link-folder-tag"></span><button class="delete-link" type="button" aria-label="Usuń link">×</button>`;
    const title = card.querySelector("a");
    title.textContent = link.name;
    title.href = link.url;
    title.target = "_blank";
    title.rel = "noopener noreferrer";
    card.querySelector("span").textContent = link.url;
    card.querySelector(".link-folder-tag").textContent =
      linkFolders.find((folder) => folder.id === link.folderId)?.name || "Bez katalogu";
    card.addEventListener("click", (event) => {
      if (event.target.closest("a, button")) return;
      window.open(link.url, "_blank", "noopener,noreferrer");
    });
    card.querySelector("button").addEventListener("click", (event) => {
      event.stopPropagation();
      links.splice(index, 1);
      storage.set("oyl-links", links);
      renderLinks();
    });
    grid.appendChild(card);
  });
}

$("#link-folder-filter").addEventListener("change", renderLinks);

$("#link-folder-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = $("#link-folder-name").value.trim();
  if (!name) return;
  if (linkFolders.some((folder) => folder.name.toLocaleLowerCase() === name.toLocaleLowerCase())) {
    $("#link-folder-name").setCustomValidity("Katalog o tej nazwie już istnieje.");
    $("#link-folder-name").reportValidity();
    return;
  }
  $("#link-folder-name").setCustomValidity("");
  const id = window.crypto?.randomUUID
    ? window.crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  linkFolders.push({ id, name });
  storage.set("oyl-link-folders", linkFolders);
  event.currentTarget.reset();
  renderLinkFolderControls();
  $("#link-folder").value = id;
  $("#link-folder-filter").value = id;
  renderLinks();
});

$("#link-folder-name").addEventListener("input", () => $("#link-folder-name").setCustomValidity(""));

$("#link-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const name = $("#link-name").value.trim();
  const url = normalizedUrl($("#link-url").value.trim());
  if (!name || !url) {
    $("#link-url").setCustomValidity("Wpisz poprawny adres rozpoczynający się od http:// lub https://");
    $("#link-url").reportValidity();
    return;
  }
  $("#link-url").setCustomValidity("");
  const folderId = $("#link-folder").value || null;
  links.unshift({ name, url, folderId });
  storage.set("oyl-links", links);
  event.currentTarget.reset();
  $("#link-folder").value = folderId || "";
  renderLinks();
});
$("#link-url").addEventListener("input", () => $("#link-url").setCustomValidity(""));

let vaultKey = null;
let vaultEntries = [];

const vaultStorageKey = "oyl-password-vault";

function bytesToBase64(bytes) {
  let binary = "";
  bytes.forEach((byte) => { binary += String.fromCharCode(byte); });
  return btoa(binary);
}

function base64ToBytes(value) {
  const binary = atob(value);
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function deriveVaultKey(password, salt) {
  const encoder = new TextEncoder();
  const baseKey = await crypto.subtle.importKey(
    "raw",
    encoder.encode(password),
    "PBKDF2",
    false,
    ["deriveKey"]
  );
  return crypto.subtle.deriveKey(
    { name: "PBKDF2", salt, iterations: 250000, hash: "SHA-256" },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function encryptVault(entries, key) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const encoded = new TextEncoder().encode(JSON.stringify(entries));
  const encrypted = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, encoded);
  return { iv: bytesToBase64(iv), data: bytesToBase64(new Uint8Array(encrypted)) };
}

async function decryptVault(encrypted, key) {
  const decrypted = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: base64ToBytes(encrypted.iv) },
    key,
    base64ToBytes(encrypted.data)
  );
  return JSON.parse(new TextDecoder().decode(decrypted));
}

async function saveVault() {
  const vault = storage.get(vaultStorageKey, null);
  const encrypted = await encryptVault(vaultEntries, vaultKey);
  storage.set(vaultStorageKey, { ...vault, iv: encrypted.iv, data: encrypted.data });
}

function lockVault() {
  vaultKey = null;
  vaultEntries = [];
  $("#vault-lock").hidden = false;
  $("#vault-content").hidden = true;
  $("#vault-master-password").value = "";
  $("#password-form").hidden = true;
  initVaultLock();
}

function initVaultLock() {
  const exists = Boolean(storage.get(vaultStorageKey, null));
  $("#vault-lock-title").textContent = exists ? "Odblokuj magazyn" : "Zabezpiecz magazyn";
  $("#vault-lock-copy").textContent = exists
    ? "Wpisz hasło główne, aby uzyskać dostęp."
    : "Utwórz hasło główne. To hasło nie może zostać odzyskane.";
  $("#vault-unlock-form button").textContent = exists ? "Odblokuj" : "Utwórz magazyn";
  $("#vault-master-password").autocomplete = exists ? "current-password" : "new-password";
  $("#vault-status").textContent = "";
}

function renderPasswords() {
  const list = $("#password-list");
  list.replaceChildren();
  if (!vaultEntries.length) {
    const empty = document.createElement("div");
    empty.className = "empty-state";
    empty.textContent = "Magazyn jest pusty. Dodaj pierwsze hasło.";
    list.appendChild(empty);
    return;
  }

  vaultEntries.forEach((entry) => {
    const card = document.createElement("div");
    card.className = "password-card";
    card.innerHTML = `
      <div><strong></strong><small></small></div>
      <div>
        <small class="password-value">••••••••</small>
        <br><small></small>
      </div>
      <div class="password-card-actions">
        <button type="button" data-action="reveal">Pokaż</button>
        <button type="button" data-action="copy">Kopiuj</button>
        <button type="button" data-action="delete">Usuń</button>
      </div>`;
    card.querySelector("strong").textContent = entry.name;
    card.querySelector(":scope > div:first-child small").textContent = entry.username || "Brak loginu";
    const value = card.querySelector(".password-value");
    value.textContent = "••••••••";
    card.querySelector(":scope > div:nth-child(2) > small:last-child").textContent = entry.url || entry.notes || "";

    card.querySelector('[data-action="reveal"]').addEventListener("click", (event) => {
      if (value.textContent === "••••••••") {
        value.textContent = entry.password;
        event.currentTarget.textContent = "Ukryj";
      } else {
        value.textContent = "••••••••";
        event.currentTarget.textContent = "Pokaż";
      }
    });
    card.querySelector('[data-action="copy"]').addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(entry.password);
        $("#vault-content-status").textContent = "Hasło skopiowane.";
      } catch {
        $("#vault-content-status").textContent = "Nie udało się skopiować hasła.";
      }
    });
    card.querySelector('[data-action="delete"]').addEventListener("click", async () => {
      if (!window.confirm(`Usunąć „${entry.name}”?`)) return;
      vaultEntries = vaultEntries.filter((item) => item.id !== entry.id);
      await saveVault();
      renderPasswords();
    });
    list.appendChild(card);
  });
}

$("#vault-unlock-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const password = $("#vault-master-password").value;
  if (password.length < 8) {
    $("#vault-status").textContent = "Hasło główne musi mieć co najmniej 8 znaków.";
    return;
  }
  if (!window.crypto || !crypto.subtle) {
    $("#vault-status").textContent = "Ten magazyn wymaga lokalnego serwera lub połączenia HTTPS.";
    return;
  }

  const existing = storage.get(vaultStorageKey, null);
  try {
    if (!existing) {
      const salt = crypto.getRandomValues(new Uint8Array(16));
      vaultKey = await deriveVaultKey(password, salt);
      vaultEntries = [];
      const encrypted = await encryptVault(vaultEntries, vaultKey);
      storage.set(vaultStorageKey, { salt: bytesToBase64(salt), iv: encrypted.iv, data: encrypted.data });
    } else {
      vaultKey = await deriveVaultKey(password, base64ToBytes(existing.salt));
      vaultEntries = await decryptVault(existing, vaultKey);
    }
    $("#vault-lock").hidden = true;
    $("#vault-content").hidden = false;
    $("#vault-status").textContent = "";
    renderPasswords();
  } catch {
    vaultKey = null;
    $("#vault-status").textContent = "Nieprawidłowe hasło główne.";
  }
});

$("#vault-lock-button").addEventListener("click", lockVault);
$("#vault-add-button").addEventListener("click", () => {
  $("#password-form").reset();
  $("#password-form").hidden = false;
  $("#password-name").focus();
});
$("#password-cancel").addEventListener("click", () => { $("#password-form").hidden = true; });

$("#password-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  vaultEntries.unshift({
    id: String(Date.now()),
    name: $("#password-name").value.trim(),
    username: $("#password-username").value.trim(),
    password: $("#password-secret").value,
    url: $("#password-url").value.trim(),
    notes: $("#password-notes").value.trim()
  });
  await saveVault();
  event.currentTarget.reset();
  event.currentTarget.hidden = true;
  renderPasswords();
});

$("#logout-button").addEventListener("click", () => {
  (async () => {
    stopNotificationTracking();
    if (supabaseClient) await supabaseClient.auth.signOut();
    lockVault();
    showLogin();
    setLoginMode("login");
  })();
});

const defaultColors = {
  sidebar: "#3b73ad",
  accent: "#ee5f2f",
  background: "#eef2f7"
};

function applyThemeColors(colors) {
  document.documentElement.style.setProperty("--sidebar-color", colors.sidebar);
  document.documentElement.style.setProperty("--accent-color", colors.accent);
  document.documentElement.style.setProperty("--cream", colors.background);
  $("#sidebar-color").value = colors.sidebar;
  $("#accent-color").value = colors.accent;
  $("#background-color").value = colors.background;
}

const storedColors = storage.get("oyl-theme-colors", defaultColors);
const savedColors = ["sidebar", "accent", "background"].every((name) =>
  /^#[0-9a-f]{6}$/i.test(storedColors[name])
) ? storedColors : defaultColors;
applyThemeColors(savedColors);

$("#color-settings-button").addEventListener("click", () => {
  if ($("#app-shell").classList.contains("sidebar-collapsed")) {
    $("#app-shell").classList.remove("sidebar-collapsed");
    storage.set("oyl-sidebar-collapsed", false);
  }
  $("#color-settings").hidden = !$("#color-settings").hidden;
});

["sidebar", "accent", "background"].forEach((name) => {
  $(`#${name}-color`).addEventListener("input", (event) => {
    const colors = {
      sidebar: $("#sidebar-color").value,
      accent: $("#accent-color").value,
      background: $("#background-color").value
    };
    applyThemeColors(colors);
    storage.set("oyl-theme-colors", colors);
  });
});

$("#reset-colors").addEventListener("click", () => {
  applyThemeColors(defaultColors);
  storage.set("oyl-theme-colors", defaultColors);
});

$("#sidebar-toggle").addEventListener("click", () => {
  const collapsed = $("#app-shell").classList.toggle("sidebar-collapsed");
  $("#sidebar-toggle").setAttribute("aria-expanded", String(!collapsed));
  $("#sidebar-toggle").setAttribute("aria-label", collapsed ? "Rozwiń menu" : "Zwiń menu");
  storage.set("oyl-sidebar-collapsed", collapsed);
});

if (storage.get("oyl-sidebar-collapsed", false)) {
  $("#app-shell").classList.add("sidebar-collapsed");
  $("#sidebar-toggle").setAttribute("aria-expanded", "false");
  $("#sidebar-toggle").setAttribute("aria-label", "Rozwiń menu");
}

$$(".nav-item").forEach((button) => {
  button.addEventListener("click", () => {
    if (!button.dataset.view) return;
    $$(".nav-item").forEach((item) => item.classList.remove("active"));
    button.classList.add("active");
    $$(".view").forEach((view) => view.classList.remove("active"));
    $(`#${button.dataset.view}-view`).classList.add("active");
    const titles = { calendar: "Twój kalendarz", notes: "Twój notatnik", links: "Twoja biblioteka", passwords: "Twój magazyn haseł", friends: "Twoi znajomi", roulette: "Koło fortuny" };
    $("#page-title").textContent = titles[button.dataset.view];
    if (button.dataset.view === "calendar") markCalendarInvitesRead();
  });
});

async function renderFriends() {
  if (!supabaseClient) return;
  const { data, error } = await supabaseClient.rpc("get_my_friendships");
  if (error) {
    $("#friends-list").innerHTML = `<div class="empty-state">${error.message}</div>`;
    return;
  }
  $("#friends-list").replaceChildren();
  if (!data?.length) {
    $("#friends-list").innerHTML = '<div class="empty-state">Nie masz jeszcze znajomych ani oczekujących zaproszeń.</div>';
    return;
  }
  data.forEach((friend) => {
    const friendshipStatus = String(friend.status || "").trim().toLowerCase();
    const card = document.createElement("div");
    card.className = "friend-card";
    card.innerHTML = `<div><strong></strong><br><small></small></div><div class="friend-card-actions"><small></small></div>`;
    card.querySelector("strong").textContent = friend.username;
    card.querySelector("div small").textContent = friend.display_name || "";
    const statusText = card.querySelector(".friend-card-actions small");
    statusText.textContent = friendshipStatus === "accepted"
      ? "Znajomy"
      : friend.direction === "incoming"
        ? "Zaproszenie otrzymane"
        : "Oczekuje";
    if (friendshipStatus === "pending" && friend.direction === "incoming") {
      const acceptButton = document.createElement("button");
      acceptButton.type = "button";
      acceptButton.className = "secondary-button friend-add-button";
      acceptButton.textContent = "Dodaj znajomego";
      acceptButton.addEventListener("click", async () => {
        acceptButton.disabled = true;
        const { data: result, error } =
          await supabaseClient.rpc("accept_friend_request", { p_friendship_id: friend.id });
        if (error) {
          $("#friend-status").textContent = error.message;
          $("#friend-status").className = "vault-status friend-status-error";
          acceptButton.disabled = false;
          return;
        }
        $("#friend-status").textContent =
          result === "accepted" ? "Znajomy został dodany." : "Nie udało się zaakceptować zaproszenia.";
        $("#friend-status").className =
          result === "accepted"
            ? "vault-status friend-status-success"
            : "vault-status friend-status-error";
        await renderFriends();
      });
      card.querySelector(".friend-card-actions").appendChild(acceptButton);

      const rejectButton = document.createElement("button");
      rejectButton.type = "button";
      rejectButton.className = "secondary-button";
      rejectButton.textContent = "Odrzuć";
      rejectButton.addEventListener("click", async () => {
        rejectButton.disabled = true;
        const { data: result, error } =
          await supabaseClient.rpc("reject_friend_request", { p_friendship_id: friend.id });
        if (error) {
          $("#friend-status").textContent = error.message;
          $("#friend-status").className = "vault-status friend-status-error";
          rejectButton.disabled = false;
          return;
        }
        $("#friend-status").textContent =
          result === "rejected" ? "Zaproszenie zostało odrzucone." : "Nie udało się odrzucić zaproszenia.";
        $("#friend-status").className =
          result === "rejected"
            ? "vault-status friend-status-success"
            : "vault-status friend-status-error";
        await renderFriends();
      });
      card.querySelector(".friend-card-actions").appendChild(rejectButton);
    }

    if (friendshipStatus === "pending" && friend.direction === "outgoing") {
      const cancelButton = document.createElement("button");
      cancelButton.type = "button";
      cancelButton.className = "secondary-button";
      cancelButton.textContent = "Anuluj zaproszenie";
      cancelButton.addEventListener("click", async () => {
        cancelButton.disabled = true;
        const { data: result, error } =
          await supabaseClient.rpc("cancel_friend_request", { p_friendship_id: friend.id });
        if (error) {
          $("#friend-status").textContent = error.message;
          $("#friend-status").className = "vault-status friend-status-error";
          cancelButton.disabled = false;
          return;
        }
        $("#friend-status").textContent =
          result === "cancelled" ? "Zaproszenie zostało anulowane." : "Nie udało się anulować zaproszenia.";
        $("#friend-status").className =
          result === "cancelled"
            ? "vault-status friend-status-success"
            : "vault-status friend-status-error";
        await renderFriends();
      });
      card.querySelector(".friend-card-actions").appendChild(cancelButton);
    }

    if (friendshipStatus === "accepted") {
      const messageButton = document.createElement("button");
      messageButton.type = "button";
      messageButton.className = "secondary-button";
      messageButton.textContent = "Wiadomość";
      messageButton.addEventListener("click", () => openFriendChat(friend.other_user_id, friend.username));
      card.querySelector(".friend-card-actions").appendChild(messageButton);

      const removeButton = document.createElement("button");
      removeButton.type = "button";
      removeButton.className = "secondary-button";
      removeButton.textContent = "Usuń znajomego";
      removeButton.addEventListener("click", async () => {
        if (!window.confirm(`Usunąć znajomego ${friend.username}?`)) return;
        removeButton.disabled = true;
        const { data: result, error } =
          await supabaseClient.rpc("remove_friend", { p_friendship_id: friend.id });
        if (error) {
          $("#friend-status").textContent = error.message;
          $("#friend-status").className = "vault-status friend-status-error";
          removeButton.disabled = false;
          return;
        }
        $("#friend-status").textContent =
          result === "removed" ? "Znajomy został usunięty." : "Nie udało się usunąć znajomego.";
        $("#friend-status").className =
          result === "removed"
            ? "vault-status friend-status-success"
            : "vault-status friend-status-error";
        await renderFriends();
      });
      card.querySelector(".friend-card-actions").appendChild(removeButton);
    }
    $("#friends-list").appendChild(card);
  });
}

let activeFriendChat = null;
let activeFriendRetention = "keep";
let friendChatTimer = null;
let friendChatChannel = null;

async function loadFriendChatMessages() {
  if (!activeFriendChat || !supabaseClient) return;
  const { error: cleanupError } = await supabaseClient.rpc("cleanup_expired_direct_messages");
  $("#friend-chat-cleanup-status").textContent = cleanupError
    ? `Automatyczne usuwanie wymaga aktualizacji bazy: ${cleanupError.message}`
    : "";
  const { data, error } = await supabaseClient
    .from("direct_messages")
    .select("id,sender_id,receiver_id,body,created_at,delete_after,expires_at")
    .or(`sender_id.eq.${currentUserId},receiver_id.eq.${currentUserId}`)
    .order("created_at", { ascending: true });
  if (error) {
    $("#friend-chat-messages").textContent = error.message;
    return;
  }
  const friendId = activeFriendChat.id;
  const messages = (data || []).filter((message) =>
    (!message.expires_at || new Date(message.expires_at).getTime() > Date.now())
    && ((message.sender_id === currentUserId && message.receiver_id === friendId)
      || (message.receiver_id === currentUserId && message.sender_id === friendId))
  );
  markFriendMessagesRead(friendId, messages);
  const list = $("#friend-chat-messages");
  list.replaceChildren();
  messages.forEach((message) => {
    const item = document.createElement("div");
    item.className = `friend-chat-message${message.sender_id === currentUserId ? " own" : ""}`;
    const body = document.createElement("div");
    body.className = "friend-chat-message-body";
    body.textContent = message.body;
    item.appendChild(body);
    const time = document.createElement("time");
    time.textContent = message.created_at ? new Date(message.created_at).toLocaleString("pl-PL") : "";
    item.appendChild(time);
    if (message.sender_id === currentUserId) {
      const deleteButton = document.createElement("button");
      deleteButton.type = "button";
      deleteButton.className = "friend-chat-message-delete";
      deleteButton.textContent = "Usuń";
      deleteButton.setAttribute("aria-label", "Usuń swoją wiadomość");
      deleteButton.addEventListener("click", async () => {
        deleteButton.disabled = true;
        const { data: deleted, error: deleteError } = await supabaseClient
          .from("direct_messages")
          .delete()
          .eq("id", message.id)
          .eq("sender_id", currentUserId)
          .select("id");
        if (deleteError || !deleted?.length) {
          $("#friend-status").textContent = deleteError?.message || "Nie udało się usunąć wiadomości.";
          $("#friend-status").className = "vault-status friend-status-error";
          deleteButton.disabled = false;
          return;
        }
        await loadFriendChatMessages();
      });
      item.appendChild(deleteButton);
    }
    list.appendChild(item);
  });
  list.scrollTop = list.scrollHeight;
  refreshUnreadMessageBadge();
}

async function loadFriendChatRetention(friendId) {
  const [userA, userB] = [currentUserId, friendId].sort();
  const selector = $("#friend-chat-retention");
  selector.disabled = true;
  const { data, error } = await supabaseClient
    .from("direct_message_settings")
    .select("delete_after")
    .eq("user_a", userA)
    .eq("user_b", userB)
    .maybeSingle();
  if (!activeFriendChat || activeFriendChat.id !== friendId) return;
  if (error) {
    $("#friend-chat-status").textContent = `Nie udało się odczytać ustawienia: ${error.message}`;
    $("#friend-chat-status").classList.remove("success");
    selector.value = "keep";
    activeFriendRetention = "keep";
  } else {
    $("#friend-chat-status").textContent = "";
    $("#friend-chat-status").classList.remove("success");
    activeFriendRetention = data?.delete_after || "keep";
    selector.value = activeFriendRetention;
  }
  selector.disabled = false;
}

function openFriendChat(friendId, username) {
  activeFriendChat = { id: friendId, username };
  $("#friend-chat").hidden = false;
  $("#friend-chat-name").textContent = username;
  $("#friend-chat-status").textContent = "";
  $("#friend-chat-status").classList.remove("success");
  $("#friend-chat-cleanup-status").textContent = "";
  $("#friend-chat-input").focus();
  loadFriendChatMessages();
  loadFriendChatRetention(friendId);
  clearInterval(friendChatTimer);
  friendChatTimer = setInterval(loadFriendChatMessages, 5000);
  if (friendChatChannel) supabaseClient.removeChannel(friendChatChannel);
  friendChatChannel = supabaseClient
    .channel(`direct_messages:${currentUserId}:${friendId}`)
    .on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "direct_messages"
    }, (payload) => {
      const message = payload.eventType === "DELETE" ? payload.old : payload.new;
      if (!activeFriendChat) return;
      const belongsToChat =
        (message.sender_id === currentUserId && message.receiver_id === activeFriendChat.id)
        || (message.sender_id === activeFriendChat.id && message.receiver_id === currentUserId);
      if (belongsToChat) loadFriendChatMessages();
    })
    .on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "direct_message_settings"
    }, (payload) => {
      const setting = payload.new;
      if (!activeFriendChat || !setting) return;
      const [userA, userB] = [currentUserId, activeFriendChat.id].sort();
      if (setting.user_a === userA && setting.user_b === userB) {
        activeFriendRetention = setting.delete_after;
        $("#friend-chat-retention").value = setting.delete_after;
        $("#friend-chat-status").textContent = "";
      }
    })
    .subscribe();
}

$("#friend-chat-close").addEventListener("click", () => {
  activeFriendChat = null;
  clearInterval(friendChatTimer);
  if (friendChatChannel) {
    supabaseClient.removeChannel(friendChatChannel);
    friendChatChannel = null;
  }
  $("#friend-chat").hidden = true;
});

$("#friend-chat-retention").addEventListener("change", async (event) => {
  if (!activeFriendChat || !supabaseClient) return;
  const selector = event.currentTarget;
  const selectedRetention = selector.value;
  const previousRetention = activeFriendRetention;
  const [userA, userB] = [currentUserId, activeFriendChat.id].sort();
  selector.disabled = true;
  const { error } = await supabaseClient
    .from("direct_message_settings")
    .upsert({
      user_a: userA,
      user_b: userB,
      delete_after: selectedRetention,
      updated_at: new Date().toISOString()
    }, { onConflict: "user_a,user_b" });
  selector.disabled = false;
  if (error) {
    selector.value = previousRetention;
    $("#friend-chat-status").textContent = `Nie udało się zapisać ustawienia: ${error.message}`;
    $("#friend-chat-status").classList.remove("success");
    return;
  }
  activeFriendRetention = selectedRetention;
  $("#friend-chat-status").textContent = "Ustawienie zapisano dla obu osób.";
  $("#friend-chat-status").classList.add("success");
});

$("#friend-chat-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!activeFriendChat || !supabaseClient) return;
  const input = $("#friend-chat-input");
  const body = input.value.trim();
  if (!body) return;
  const submitButton = event.currentTarget.querySelector("button");
  submitButton.disabled = true;
  const { error } = await supabaseClient.from("direct_messages").insert({
    sender_id: currentUserId,
    receiver_id: activeFriendChat.id,
    body
  });
  submitButton.disabled = false;
  if (error) {
    $("#friend-status").textContent = error.message;
    $("#friend-status").className = "vault-status friend-status-error";
    return;
  }
  input.value = "";
  await loadFriendChatMessages();
});

$("#friend-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if (!supabaseClient) return;
  const username = $("#friend-username").value.trim();
  if (!username) return;
  const status = $("#friend-status");
  status.textContent = "Wysyłanie...";
  status.classList.remove("friend-status-success", "friend-status-error", "friend-status-info");
  status.classList.add("friend-status-info");
  const { data, error } = await supabaseClient.rpc("send_friend_request", { p_username: username });
  if (error) {
    status.textContent = error.message;
    status.classList.remove("friend-status-success", "friend-status-info");
    status.classList.add("friend-status-error");
    return;
  }
  const messages = {
    sent: "Zaproszenie zostało wysłane.",
    not_found: "Nie znaleziono użytkownika o tej nazwie.",
    self: "Nie możesz dodać samego siebie.",
    already_requested: "Zaproszenie jest już oczekujące.",
    accepted: "Ten użytkownik jest już na liście znajomych."
  };
  status.textContent = messages[data] || "Nie udało się wysłać zaproszenia.";
  status.classList.remove("friend-status-success", "friend-status-error", "friend-status-info");
  status.classList.add(data === "sent" || data === "already_requested"
    ? "friend-status-success"
    : ["not_found", "self", "accepted"].includes(data)
      ? "friend-status-info"
      : "friend-status-error");
  event.currentTarget.reset();
  await renderFriends();
});

document.querySelector('[data-view="friends"]')?.addEventListener("click", renderFriends);
document.querySelector('[data-view="friends"]')?.addEventListener("click", refreshEventParticipants);

const rouletteCanvas = $("#roulette-wheel");
const rouletteOptions = $("#roulette-options");
const rouletteSpin = $("#roulette-spin");
const rouletteResult = $("#roulette-result");
const rouletteDefaultOptions = ["Pizza", "Sushi", "Makaron", "Tacos"];
const rouletteColors = ["#ee5f2f", "#315b8a", "#e9b949", "#54a767", "#8a63d2", "#d94f70", "#31a7a7", "#d98324"];
let rouletteRotation = 0;
let rouletteSpinning = false;
let rouletteTargetIndex = null;

function getRouletteOptions() {
  return rouletteOptions.value
    .split(/\r?\n/)
    .map((option) => option.trim())
    .filter(Boolean)
    .slice(0, 20);
}

function drawRoulette() {
  if (!rouletteCanvas) return;
  const ctx = rouletteCanvas.getContext("2d");
  const options = getRouletteOptions();
  const center = rouletteCanvas.width / 2;
  const radius = center - 10;
  ctx.clearRect(0, 0, rouletteCanvas.width, rouletteCanvas.height);
  ctx.save();
  ctx.translate(center, center);

  if (!options.length) {
    ctx.beginPath();
    ctx.arc(0, 0, radius, 0, Math.PI * 2);
    ctx.fillStyle = "#eef2f7";
    ctx.fill();
    ctx.strokeStyle = "#777";
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.fillStyle = "#666";
    ctx.font = "700 18px Tahoma, Arial";
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("Dodaj pozycje", 0, 0);
    ctx.restore();
    return;
  }

  const slice = Math.PI * 2 / options.length;
  options.forEach((option, index) => {
    const start = -Math.PI / 2 + index * slice;
    const end = start + slice;
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.arc(0, 0, radius, start, end);
    ctx.closePath();
    ctx.fillStyle = rouletteColors[index % rouletteColors.length];
    ctx.fill();
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.save();
    ctx.rotate(start + slice / 2);
    ctx.textAlign = "right";
    ctx.textBaseline = "middle";
    ctx.fillStyle = "#fff";
    ctx.font = "700 15px Tahoma, Arial";
    const maxLength = options.length > 10 ? 16 : 22;
    const label = option.length > maxLength ? `${option.slice(0, maxLength - 1)}…` : option;
    ctx.fillText(label, radius - 18, 0);
    ctx.restore();
  });

  ctx.beginPath();
  ctx.arc(0, 0, 28, 0, Math.PI * 2);
  ctx.fillStyle = "#fff";
  ctx.fill();
  ctx.strokeStyle = "#777";
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.restore();
}

function saveRouletteOptions() {
  localStorage.setItem("oyl-roulette-options", rouletteOptions.value);
  drawRoulette();
  rouletteResult.textContent = "Koło zaktualizowane.";
}

function randomIndex(length) {
  if (window.crypto?.getRandomValues) {
    const values = new Uint32Array(1);
    window.crypto.getRandomValues(values);
    return values[0] % length;
  }
  return Math.floor(Math.random() * length);
}

if (rouletteCanvas && rouletteOptions) {
  const savedOptions = localStorage.getItem("oyl-roulette-options");
  rouletteOptions.value = savedOptions ?? rouletteDefaultOptions.join("\n");
  drawRoulette();

  rouletteOptions.addEventListener("input", saveRouletteOptions);
  rouletteSpin.addEventListener("click", () => {
    const options = getRouletteOptions();
    if (rouletteSpinning || options.length < 2) {
      rouletteResult.textContent = options.length < 2 ? "Wpisz co najmniej dwie pozycje." : rouletteResult.textContent;
      return;
    }
    rouletteSpinning = true;
    rouletteSpin.disabled = true;
    rouletteResult.textContent = "Losowanie...";
    const firstIsKosa = options[0]?.trim().toLocaleLowerCase("pl") === "kosa";
    const secondIsKosa = options[1]?.trim().toLocaleLowerCase("pl") === "kosa";
    if (firstIsKosa) {
      rouletteTargetIndex = 0;
    } else if (secondIsKosa) {
      const availableIndexes = options
        .map((_, index) => index)
        .filter((index) => index !== 1);
      rouletteTargetIndex = availableIndexes[randomIndex(availableIndexes.length)];
    } else {
      rouletteTargetIndex = randomIndex(options.length);
    }
    const slice = 360 / options.length;
    const targetCenter = rouletteTargetIndex * slice + slice / 2;
    const targetRotation = (360 - targetCenter) % 360;
    const currentRotation = ((rouletteRotation % 360) + 360) % 360;
    const delta = (targetRotation - currentRotation + 360) % 360;
    rouletteRotation += 360 * 5 + delta;
    rouletteCanvas.style.transform = `rotate(${rouletteRotation}deg)`;
  });

  rouletteCanvas.addEventListener("transitionend", () => {
    if (!rouletteSpinning) return;
    rouletteSpinning = false;
    rouletteSpin.disabled = false;
    const options = getRouletteOptions();
    if (rouletteTargetIndex !== null && options[rouletteTargetIndex]) {
      rouletteResult.textContent = `Wylosowano: ${options[rouletteTargetIndex]}`;
    }
  });

  $("#roulette-reset")?.addEventListener("click", () => {
    if (rouletteSpinning) return;
    rouletteCanvas.style.transition = "none";
    rouletteRotation = 0;
    rouletteCanvas.style.transform = "rotate(0deg)";
    rouletteOptions.value = rouletteDefaultOptions.join("\n");
    localStorage.removeItem("oyl-roulette-options");
    drawRoulette();
    rouletteResult.textContent = "Koło zresetowane.";
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        rouletteCanvas.style.transition = "";
      });
    });
  });
}

renderCalendar();
renderNotes();
renderLinks();
initVaultLock();
initAppAuth();
