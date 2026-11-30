const selectionPopupEnabled = document.getElementById('selectionPopupEnabled');

chrome.storage.local.get({ selectionPopupEnabled: false }).then(settings => {
    selectionPopupEnabled.checked = settings.selectionPopupEnabled === true;
    selectionPopupEnabled.disabled = false;
});

selectionPopupEnabled.addEventListener('change', () => {
    chrome.storage.local.set({ selectionPopupEnabled: selectionPopupEnabled.checked });
});

chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes.selectionPopupEnabled) {
        selectionPopupEnabled.checked = changes.selectionPopupEnabled.newValue === true;
    }
});
