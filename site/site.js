// After a download starts, show what the Mac will ask.
for (const link of document.querySelectorAll('a[download]')) link.addEventListener('click', () => setTimeout(() => {
  document.querySelector('#open').scrollIntoView()
  document.querySelector('#started').hidden = false
}, 700))
