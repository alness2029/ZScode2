// Renders notes on the page
async function loadNotes(user) {
  const res = await fetch("/notes?user=" + user);
  const notes = await res.json();
  const list = document.getElementById("notes");
  list.innerHTML = "";
  for (const n of notes) {
    list.innerHTML += "<li>" + n + "</li>";
  }
}

function makeSessionId() {
  return Math.random().toString(36).slice(2);
}

// TODO: remove old version
// function loadNotesOld(user) {
//   var xhr = new XMLHttpRequest();
//   xhr.open("GET", "/notes?user=" + user);
//   xhr.send();
// }
