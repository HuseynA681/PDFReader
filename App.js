import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  StyleSheet, Text, View, TouchableOpacity, TextInput,
  SafeAreaView, Alert, ActivityIndicator, ScrollView, Platform
} from 'react-native';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system';
import * as Speech from 'expo-speech';
import { WebView } from 'react-native-webview';

const PDF_EXTRACTOR_HTML = `
<!DOCTYPE html>
<html>
<head>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js"></script>
</head>
<body>
<script>
  pdfjsLib.GlobalWorkerOptions.workerSrc = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';

  async function extractText(base64Data) {
    try {
      const binary = atob(base64Data);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

      const pdf = await pdfjsLib.getDocument({ data: bytes }).promise;
      let fullText = '';
      for (let i = 1; i <= pdf.numPages; i++) {
        const page = await pdf.getPage(i);
        const content = await page.getTextContent();
        fullText += content.items.map(item => item.str).join(' ') + '\\n\\n';
      }
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'SUCCESS', text: fullText.trim() }));
    } catch (err) {
      window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'ERROR', message: err.message }));
    }
  }
</script>
</body>
</html>
`;

const regionNames =
  typeof Intl !== 'undefined' && Intl.DisplayNames
    ? new Intl.DisplayNames(['en'], { type: 'region' })
    : null;

const languageNames =
  typeof Intl !== 'undefined' && Intl.DisplayNames
    ? new Intl.DisplayNames(['en'], { type: 'language' })
    : null;

function formatLangLabel(langCode) {
  if (!langCode) return 'Unknown';
  const normalized = langCode.replace('_', '-');
  const [baseLang, region] = normalized.split('-');

  let langLabel = baseLang.toUpperCase();
  try {
    if (languageNames && baseLang) {
      langLabel = languageNames.of(baseLang) || langLabel;
    }
  } catch (e) {}

  let regionLabel = '';
  try {
    if (regionNames && region) {
      regionLabel = regionNames.of(region.toUpperCase()) || region.toUpperCase();
    }
  } catch (e) {}

  return regionLabel ? `${langLabel} (${regionLabel}) · ${normalized}` : `${langLabel} · ${normalized}`;
}

export default function App() {
  const [fileName, setFileName] = useState('No PDF selected');
  const [extractedText, setExtractedText] = useState('');
  const [isExtracting, setIsExtracting] = useState(false);
  const [isSpeaking, setIsSpeaking] = useState(false);
  const [speed, setSpeed] = useState(1.0);

  const [allVoices, setAllVoices] = useState([]);
  const [selectedLang, setSelectedLang] = useState('');
  const [selectedVoiceId, setSelectedVoiceId] = useState('');
  const [openMenu, setOpenMenu] = useState(null); // 'lang' | 'voice' | null

  const webViewRef = useRef(null);
  const stopFlagRef = useRef(false);

  const pickBestVoiceForLang = (voices, langCode) => {
    const matching = voices.filter(v => v.lang === langCode);
    if (!matching.length) return null;

    if (langCode.toLowerCase().startsWith('az')) {
      return (
        matching.find(v => v.name.toLowerCase().includes('babek')) ||
        matching.find(v => !v.name.toLowerCase().includes('banu')) ||
        matching[0]
      );
    }

    if (langCode.toLowerCase().startsWith('tr')) {
      return (
        matching.find(v => v.name.toLowerCase().includes('ahmet') || v.name.toLowerCase().includes('cem')) ||
        matching[0]
      );
    }

    return matching[0];
  };

  const loadVoices = async () => {
    let normalizedVoices = [];

    if (Platform.OS === 'web' && 'speechSynthesis' in window) {
      const voices = window.speechSynthesis.getVoices();
      if (!voices.length) return;
      normalizedVoices = voices.map((v, idx) => ({
        id: v.voiceURI || `${v.name}-${v.lang}-${idx}`,
        name: v.name,
        lang: v.lang,
      }));
    } else {
      const voices = await Speech.getAvailableVoicesAsync();
      if (!voices.length) return;
      normalizedVoices = voices.map((v, idx) => ({
        id: v.identifier || `${v.name}-${v.language}-${idx}`,
        name: v.name,
        lang: v.language,
      }));
    }

    setAllVoices(normalizedVoices);

    if (!selectedLang) {
      const babek = normalizedVoices.find(
        v => v.lang.toLowerCase().startsWith('az') && v.name.toLowerCase().includes('babek')
      );
      const anyAz = normalizedVoices.find(v => v.lang.toLowerCase().startsWith('az'));
      const anyTr = normalizedVoices.find(v => v.lang.toLowerCase().startsWith('tr'));
      const defaultVoice = babek || anyAz || anyTr || normalizedVoices[0];

      if (defaultVoice) {
        setSelectedLang(defaultVoice.lang);
        setSelectedVoiceId(defaultVoice.id);
      }
    }
  };

  useEffect(() => {
    loadVoices();
    if (Platform.OS === 'web' && 'speechSynthesis' in window) {
      window.speechSynthesis.onvoiceschanged = loadVoices;
      const timer = setTimeout(loadVoices, 1000);
      return () => clearTimeout(timer);
    }
  }, []);

  const languages = useMemo(() => {
    const uniqueLangs = Array.from(new Set(allVoices.map(v => v.lang).filter(Boolean)));
    return uniqueLangs.sort((a, b) => {
      const aIsAz = a.toLowerCase().startsWith('az') ? -1 : 0;
      const bIsAz = b.toLowerCase().startsWith('az') ? -1 : 0;
      if (aIsAz !== bIsAz) return aIsAz - bIsAz;

      const aIsEn = a.toLowerCase().startsWith('en') ? -1 : 0;
      const bIsEn = b.toLowerCase().startsWith('en') ? -1 : 0;
      if (aIsEn !== bIsEn) return aIsEn - bIsEn;

      return formatLangLabel(a).localeCompare(formatLangLabel(b));
    });
  }, [allVoices]);

  const voicesForSelectedLang = useMemo(() => {
    return allVoices.filter(v => v.lang === selectedLang);
  }, [allVoices, selectedLang]);

  const activeVoiceObj = useMemo(() => {
    return allVoices.find(v => v.id === selectedVoiceId) || voicesForSelectedLang[0] || null;
  }, [allVoices, selectedVoiceId, voicesForSelectedLang]);

  const handleSelectLanguage = (langCode) => {
    setSelectedLang(langCode);
    const best = pickBestVoiceForLang(allVoices, langCode);
    setSelectedVoiceId(best ? best.id : '');
    setOpenMenu(null);
  };

  const handleSelectVoice = (voiceId) => {
    setSelectedVoiceId(voiceId);
    setOpenMenu(null);
  };

  const pickPDF = async () => {
    try {
      const result = await DocumentPicker.getDocumentAsync({
        type: 'application/pdf',
        copyToCacheDirectory: true,
      });

      if (result.canceled) return;
      const file = result.assets[0];
      setFileName(file.name);
      setIsExtracting(true);
      setExtractedText('');

      if (Platform.OS === 'web') {
        if (!window.pdfjsLib) {
          await new Promise((resolve) => {
            const script = document.createElement('script');
            script.src = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js';
            script.onload = resolve;
            document.head.appendChild(script);
          });
          window.pdfjsLib.GlobalWorkerOptions.workerSrc =
            'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js';
        }
        const response = await fetch(file.uri);
        const arrayBuffer = await response.arrayBuffer();
        const pdf = await window.pdfjsLib.getDocument({ data: arrayBuffer }).promise;
        let fullText = '';
        for (let i = 1; i <= pdf.numPages; i++) {
          const page = await pdf.getPage(i);
          const content = await page.getTextContent();
          fullText += content.items.map((item) => item.str).join(' ') + '\n\n';
        }
        setExtractedText(fullText.trim());
        setIsExtracting(false);
      } else {
        const base64 = await FileSystem.readAsStringAsync(file.uri, {
          encoding: FileSystem.EncodingType.Base64,
        });
        webViewRef.current?.injectJavaScript(`extractText("${base64}"); true;`);
      }
    } catch (err) {
      setIsExtracting(false);
      Alert.alert('Error', 'Failed to read file: ' + err.message);
    }
  };

  const handleWebViewMessage = (event) => {
    setIsExtracting(false);
    const data = JSON.parse(event.nativeEvent.data);
    if (data.type === 'SUCCESS') {
      setExtractedText(data.text);
    } else {
      Alert.alert('PDF Error', data.message);
    }
  };

  const toggleSpeech = async () => {
    if (isSpeaking) {
      stopFlagRef.current = true;
      if (Platform.OS === 'web') {
        window.speechSynthesis.cancel();
      } else {
        Speech.stop();
      }
      setIsSpeaking(false);
      return;
    }

    const cleanText = extractedText.trim();
    if (!cleanText) return;

    stopFlagRef.current = false;
    setOpenMenu(null);

    const isTurkishVoice = activeVoiceObj && activeVoiceObj.lang.toLowerCase().startsWith('tr');
    const textToRead = isTurkishVoice
      ? cleanText.replace(/ə/g, 'e').replace(/Ə/g, 'E')
      : cleanText;

    if (Platform.OS === 'web') {
      if (!('speechSynthesis' in window)) {
        alert('Text-to-speech not supported in this browser.');
        return;
      }

      window.speechSynthesis.cancel();
      setIsSpeaking(true);

      const nativeVoices = window.speechSynthesis.getVoices();
      const matchedNative = activeVoiceObj
        ? nativeVoices.find(v => v.name === activeVoiceObj.name && v.lang === activeVoiceObj.lang) ||
          nativeVoices.find(v => v.voiceURI === activeVoiceObj.id)
        : null;

      const chunks = textToRead.match(/[^.!?]+[.!?]+|[^.!?]+/g) || [textToRead];

      for (let i = 0; i < chunks.length; i++) {
        if (stopFlagRef.current) break;
        const part = chunks[i].trim();
        if (!part) continue;

        await new Promise((resolve) => {
          const utterance = new SpeechSynthesisUtterance(part);
          if (matchedNative) {
            utterance.voice = matchedNative;
            utterance.lang = matchedNative.lang;
          } else if (selectedLang) {
            utterance.lang = selectedLang;
          }
          utterance.rate = speed;

          utterance.onend = () => resolve();
          utterance.onerror = () => resolve();

          window.currentUtterance = utterance;
          window.speechSynthesis.speak(utterance);
        });
      }

      setIsSpeaking(false);
    } else {
      setIsSpeaking(true);
      Speech.speak(textToRead, {
        voice: activeVoiceObj ? activeVoiceObj.id : undefined,
        language: activeVoiceObj ? activeVoiceObj.lang : selectedLang || undefined,
        rate: speed,
        onDone: () => setIsSpeaking(false),
        onStopped: () => setIsSpeaking(false),
        onError: () => setIsSpeaking(false),
      });
    }
  };

  const changeSpeed = (delta) => {
    setSpeed((prev) => Math.min(1.5, Math.max(0.7, Number((prev + delta).toFixed(1)))));
  };

  return (
    <SafeAreaView style={styles.container}>
      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <Text style={styles.title}>Presentation Reader</Text>
        <Text style={styles.subtitle}>Pick your presentation PDF to listen aloud</Text>

        {/* PDF Picker Card */}
        <View style={styles.card}>
          <Text style={styles.fileName} numberOfLines={1}>{fileName}</Text>
          <TouchableOpacity style={styles.primaryBtn} onPress={pickPDF} disabled={isExtracting}>
            {isExtracting ? (
              <ActivityIndicator color="#fff" />
            ) : (
              <Text style={styles.btnText}>Select PDF File</Text>
            )}
          </TouchableOpacity>
        </View>

        {/* Compact Language & Voice Dropdown Card */}
        <View style={styles.card}>
          <View style={styles.rowBetween}>
            <Text style={styles.label}>
              Language & Voice ({languages.length} langs · {allVoices.length} voices)
            </Text>
            <TouchableOpacity onPress={loadVoices}>
              <Text style={styles.refreshLink}>↻ Refresh</Text>
            </TouchableOpacity>
          </View>

          {languages.length === 0 ? (
            <Text style={styles.hintText}>
              Loading system voices... If none appear, tap Refresh or check browser/device voice settings.
            </Text>
          ) : (
            <View style={{ gap: 10 }}>
              {/* Language Dropdown */}
              <View>
                <Text style={styles.subLabel}>Language</Text>
                <TouchableOpacity
                  style={styles.dropdownBtn}
                  onPress={() => setOpenMenu(openMenu === 'lang' ? null : 'lang')}
                >
                  <Text style={styles.dropdownText} numberOfLines={1}>
                    {selectedLang ? formatLangLabel(selectedLang) : 'Choose a language'}
                  </Text>
                  <Text style={styles.chevron}>{openMenu === 'lang' ? '▲' : '▼'}</Text>
                </TouchableOpacity>

                {openMenu === 'lang' && (
                  <ScrollView style={styles.dropdownList} nestedScrollEnabled>
                    {languages.map((lang) => {
                      const active = lang === selectedLang;
                      return (
                        <TouchableOpacity
                          key={lang}
                          style={[styles.dropdownItem, active && styles.dropdownItemActive]}
                          onPress={() => handleSelectLanguage(lang)}
                        >
                          <Text style={styles.dropdownItemText} numberOfLines={1}>
                            {active ? '● ' : ''}{formatLangLabel(lang)}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </ScrollView>
                )}
              </View>

              {/* Voice Dropdown */}
              <View>
                <Text style={styles.subLabel}>Voice</Text>
                <TouchableOpacity
                  style={styles.dropdownBtn}
                  onPress={() => setOpenMenu(openMenu === 'voice' ? null : 'voice')}
                >
                  <Text style={styles.dropdownText} numberOfLines={1}>
                    {activeVoiceObj ? activeVoiceObj.name : 'Choose a voice'}
                  </Text>
                  <Text style={styles.chevron}>{openMenu === 'voice' ? '▲' : '▼'}</Text>
                </TouchableOpacity>

                {openMenu === 'voice' && (
                  <ScrollView style={styles.dropdownList} nestedScrollEnabled>
                    {voicesForSelectedLang.map((v) => {
                      const active = activeVoiceObj && v.id === activeVoiceObj.id;
                      return (
                        <TouchableOpacity
                          key={v.id}
                          style={[styles.dropdownItem, active && styles.dropdownItemActive]}
                          onPress={() => handleSelectVoice(v.id)}
                        >
                          <Text style={styles.dropdownItemText} numberOfLines={1}>
                            {active ? '● ' : ''}{v.name}
                          </Text>
                        </TouchableOpacity>
                      );
                    })}
                  </ScrollView>
                )}
              </View>
            </View>
          )}
        </View>

        {/* Speed Card */}
        <View style={styles.card}>
          <Text style={styles.label}>Reading Speed: {speed.toFixed(1)}x</Text>
          <View style={styles.row}>
            <TouchableOpacity style={styles.smallBtn} onPress={() => changeSpeed(-0.1)}>
              <Text style={styles.btnText}>- Slower</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.smallBtn} onPress={() => setSpeed(1.0)}>
              <Text style={styles.btnText}>1.0x</Text>
            </TouchableOpacity>
            <TouchableOpacity style={styles.smallBtn} onPress={() => changeSpeed(0.1)}>
              <Text style={styles.btnText}>+ Faster</Text>
            </TouchableOpacity>
          </View>
        </View>

        {/* Play / Stop Button */}
        <TouchableOpacity
          style={[
            styles.playBtn,
            isSpeaking && styles.stopBtn,
            !extractedText.trim() && styles.disabledBtn,
          ]}
          onPress={toggleSpeech}
          disabled={!extractedText.trim()}
        >
          <Text style={styles.playBtnText}>
            {isSpeaking ? '■ Stop Reading' : '▶ Read Aloud'}
          </Text>
        </TouchableOpacity>

        {/* Extracted Text Box */}
        <View style={styles.card}>
          <Text style={styles.label}>Extracted Text (Editable)</Text>
          <TextInput
            style={styles.textArea}
            multiline
            value={extractedText}
            onChangeText={setExtractedText}
            placeholder="Your presentation text will appear here..."
            placeholderTextColor="#666"
          />
        </View>
      </ScrollView>

      {/* Hidden PDF.js Worker for iOS */}
      {Platform.OS !== 'web' && (
        <View style={{ height: 0, width: 0, overflow: 'hidden' }}>
          <WebView
            ref={webViewRef}
            originWhitelist={['*']}
            source={{ html: PDF_EXTRACTOR_HTML }}
            onMessage={handleWebViewMessage}
          />
        </View>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#111' },
  scroll: { padding: 20, gap: 16 },
  title: { fontSize: 28, fontWeight: 'bold', color: '#fff' },
  subtitle: { fontSize: 15, color: '#aaa', marginBottom: 8 },
  card: { backgroundColor: '#1c1c1e', borderRadius: 16, padding: 16, gap: 12 },
  fileName: { color: '#ccc', fontSize: 15, fontWeight: '600', textAlign: 'center' },
  label: { color: '#ccc', fontSize: 14, fontWeight: '600' },
  subLabel: { color: '#999', fontSize: 12, fontWeight: '600', marginBottom: 4 },
  row: { flexDirection: 'row', gap: 10, justifyContent: 'space-between' },
  rowBetween: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' },
  refreshLink: { color: '#0a84ff', fontSize: 14, fontWeight: '600' },
  hintText: { color: '#aaa', fontSize: 13, lineHeight: 18 },
  dropdownBtn: {
    backgroundColor: '#2c2c2e',
    borderRadius: 10,
    paddingHorizontal: 14,
    paddingVertical: 12,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  dropdownText: { color: '#fff', fontSize: 14, fontWeight: '500', flex: 1 },
  chevron: { color: '#aaa', fontSize: 12 },
  dropdownList: {
    maxHeight: 200,
    backgroundColor: '#252527',
    borderRadius: 10,
    marginTop: 6,
    borderWidth: 1,
    borderColor: '#3a3a3c',
  },
  dropdownItem: {
    paddingHorizontal: 14,
    paddingVertical: 11,
    borderBottomWidth: 1,
    borderBottomColor: '#323234',
  },
  dropdownItemActive: {
    backgroundColor: '#0a84ff',
  },
  dropdownItemText: { color: '#fff', fontSize: 14 },
  primaryBtn: { backgroundColor: '#0a84ff', padding: 15, borderRadius: 12, alignItems: 'center' },
  smallBtn: { flex: 1, backgroundColor: '#2c2c2e', padding: 12, borderRadius: 10, alignItems: 'center' },
  playBtn: { backgroundColor: '#30d158', padding: 18, borderRadius: 14, alignItems: 'center' },
  stopBtn: { backgroundColor: '#ff453a' },
  disabledBtn: { opacity: 0.35 },
  btnText: { color: '#fff', fontSize: 16, fontWeight: '600' },
  playBtnText: { color: '#fff', fontSize: 19, fontWeight: 'bold' },
  textArea: {
    backgroundColor: '#2c2c2e', color: '#fff', borderRadius: 10,
    padding: 12, height: 200, textAlignVertical: 'top', fontSize: 15
  }
});