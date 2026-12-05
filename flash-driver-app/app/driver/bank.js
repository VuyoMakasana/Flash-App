// Driver payout bank account (South Africa).
//
// FI-167 / FI-168: the driver picks a bank (searchable; only banks that
// support account validation), Personal or Business (only what that bank
// supports, Personal by default), the name exactly as it appears at the bank,
// the account number, and their SA ID number (or passport). The backend
// checks it with Paystack; only a full pass returns a short-lived token, and
// saving (with the password, as before) uses what Paystack confirmed.
//
// The ID / passport number is only held in this screen's state until the
// check is done: it is cleared after a pass and whenever the driver leaves
// the screen. It is never stored, logged or sent to analytics.

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  View, Text, StyleSheet, TouchableOpacity, TextInput,
  ActivityIndicator, ScrollView,
} from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { useFocusEffect } from '@react-navigation/native';
import driverApi from '../../services/api';
import { useDriver } from '../../context/DriverContext';
import {
  saIdNumberError, passportNumberError, accountNumberError, accountNameError,
  accountTypesFor, bankErrorMessage,
} from '../../services/bankValidation';

const CONSENT_TEXT =
  'We use your ID number once, to confirm this bank account is yours with our payment provider Paystack. Flash does not store it.';

const TYPE_LABELS = { personal: 'Personal', business: 'Business' };

export default function BankAccountScreen() {
  const router = useRouter();
  const { driver } = useDriver();

  // Bank list
  const [banks, setBanks] = useState([]);
  const [banksLoading, setBanksLoading] = useState(true);
  const [banksError, setBanksError] = useState('');
  const [existingAccount, setExistingAccount] = useState(null);
  const [bankSearch, setBankSearch] = useState('');
  const [showBankList, setShowBankList] = useState(false);

  // Form
  const [selectedBank, setSelectedBank] = useState(null);
  const [accountType, setAccountType] = useState('personal');
  const [accountName, setAccountName] = useState(driver?.name || '');
  const [accountNumber, setAccountNumber] = useState('');
  const [usePassport, setUsePassport] = useState(false);
  const [documentNumber, setDocumentNumber] = useState('');
  const [fieldErrors, setFieldErrors] = useState({});
  const [formError, setFormError] = useState('');

  // After a pass
  // What Paystack confirmed, as submitted: { token, bankCode, bankName,
  // accountNumber, accountName, accountType }. The screen shows this snapshot,
  // not the live form fields, so it always matches what the token saves.
  const [verification, setVerification] = useState(null);
  const [password, setPassword] = useState('');
  const [step, setStep] = useState('form'); // 'form' | 'verified' | 'done'

  const [verifying, setVerifying] = useState(false);
  const [saving, setSaving] = useState(false);
  // Refs guard against a double tap before the disabled state renders.
  const busyRef = useRef(false);
  const mountedRef = useRef(true);
  // Set once a new account is saved, so a slow initial account read can't
  // replace the new card with the old account (CodeRabbit on #114).
  const accountSavedRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  // Pre-fill the name once the profile has loaded, without overwriting edits.
  useEffect(() => {
    if (driver?.name) setAccountName((current) => current || driver.name);
  }, [driver?.name]);

  // Clear the ID / passport number (and the password) whenever the driver
  // leaves this screen.
  useFocusEffect(useCallback(() => () => {
    setDocumentNumber('');
    setPassword('');
  }, []));

  const loadBanks = useCallback(async () => {
    setBanksLoading(true);
    setBanksError('');
    try {
      const { banks: list } = await driverApi.bank.getBanks();
      if (!mountedRef.current) return;
      if (!list.length) {
        setBanksError("The bank list didn't load.");
      }
      setBanks(list);
    } catch (e) {
      if (!mountedRef.current || e?.message === 'SESSION_EXPIRED') return;
      setBanksError(bankErrorMessage(e, "The bank list didn't load."));
    } finally {
      if (mountedRef.current) setBanksLoading(false);
    }
  }, []);

  const loadAccount = useCallback(async () => {
    try {
      const { account } = await driverApi.bank.getAccount();
      if (mountedRef.current && account && !accountSavedRef.current) setExistingAccount(account);
    } catch (_) {
      // No existing account card if this fails; the form still works.
    }
  }, []);

  useEffect(() => {
    loadBanks().catch(() => {});
    loadAccount().catch(() => {});
  }, [loadBanks, loadAccount]);

  const bankName = (code) => banks.find((b) => b.code === code)?.name || '';
  const typesForSelected = accountTypesFor(selectedBank);

  const chooseBank = (bank) => {
    setSelectedBank(bank);
    setShowBankList(false);
    setBankSearch('');
    const types = accountTypesFor(bank);
    if (!types.includes(accountType)) setAccountType(types[0]);
    setFieldErrors((f) => ({ ...f, bank: '' }));
  };

  const documentError = (value) => (usePassport ? passportNumberError(value) : saIdNumberError(value));

  const checkDocumentOnBlur = () => {
    if (!documentNumber) return;
    setFieldErrors((f) => ({ ...f, document: documentError(documentNumber) }));
  };

  const toggleDocumentType = () => {
    setUsePassport((p) => !p);
    setDocumentNumber('');
    setFieldErrors((f) => ({ ...f, document: '' }));
  };

  const handleVerify = async () => {
    if (busyRef.current) return;
    setFormError('');
    const errors = {
      bank: selectedBank ? '' : 'Choose your bank.',
      name: accountNameError(accountName),
      account: accountNumberError(accountNumber),
      document: documentError(documentNumber),
    };
    setFieldErrors(errors);
    if (Object.values(errors).some(Boolean)) return;

    // Snapshot of exactly what is submitted.
    const submitted = {
      bankCode: selectedBank.code,
      bankName: selectedBank.name,
      accountNumber,
      accountType,
      accountName: accountName.trim(),
    };
    busyRef.current = true;
    setVerifying(true);
    try {
      const res = await driverApi.bank.verifyAccount({
        ...submitted,
        documentType: usePassport ? 'passportNumber' : 'identityNumber',
        documentNumber: documentNumber.replace(/\s+/g, ''),
      });
      if (!mountedRef.current) return;
      if (res?.verified === true && res.verification_token) {
        setVerification({
          ...submitted,
          token: res.verification_token,
          accountName: res.account_name || submitted.accountName,
          accountType: res.account_type || submitted.accountType,
        });
        // The check is done: the ID / passport number isn't needed any more.
        setDocumentNumber('');
        setStep('verified');
      } else {
        setFormError("Your bank couldn't confirm these details. Check them and try again.");
      }
    } catch (e) {
      if (!mountedRef.current || e?.message === 'SESSION_EXPIRED') return;
      setFormError(bankErrorMessage(e, "We couldn't check these details. Please try again."));
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setVerifying(false);
    }
  };

  const startOver = () => {
    setVerification(null);
    setPassword('');
    setDocumentNumber('');
    setFormError('');
    setStep('form');
  };

  const handleSave = async () => {
    if (busyRef.current || !verification) return;
    if (!password) { setFormError('Enter your password to confirm this change.'); return; }
    setFormError('');
    busyRef.current = true;
    setSaving(true);
    try {
      await driverApi.bank.saveAccount(verification.token, password);
      accountSavedRef.current = true;
      if (!mountedRef.current) return;
      const saved = verification.accountNumber;
      setExistingAccount({
        account_name: verification.accountName,
        bank_code: verification.bankCode,
        masked_account_number: `${'*'.repeat(Math.max(saved.length - 4, 0))}${saved.slice(-4)}`,
      });
      setPassword('');
      setDocumentNumber('');
      setVerification(null);
      setAccountNumber('');
      setStep('done');
    } catch (e) {
      if (!mountedRef.current || e?.message === 'SESSION_EXPIRED') return;
      if (e?.code === 'VERIFICATION_EXPIRED') {
        startOver();
        setFormError('Your bank check expired. Please check your details again.');
        return;
      }
      setFormError(bankErrorMessage(e, "We couldn't save your bank account. Please try again."));
    } finally {
      busyRef.current = false;
      if (mountedRef.current) setSaving(false);
    }
  };

  const filteredBanks = banks.filter((b) =>
    b.name.toLowerCase().includes(bankSearch.trim().toLowerCase()),
  );

  if (banksLoading && !banks.length) {
    return (
      <View style={styles.center}>
        <ActivityIndicator size="large" color="#f59e0b" />
        <Text style={styles.loadingText}>Loading banks…</Text>
      </View>
    );
  }

  return (
    <ScrollView style={styles.container} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
      <View style={styles.header}>
        <TouchableOpacity onPress={() => router.back()} style={styles.back} accessibilityLabel="Back">
          <Ionicons name="arrow-back" size={22} color="#fff" />
        </TouchableOpacity>
        <Text style={styles.title}>Payout Account</Text>
        <View style={{ width: 36 }} />
      </View>

      {existingAccount && (
        <View style={styles.existingCard}>
          <Ionicons name="checkmark-circle" size={20} color="#10b981" />
          <View style={{ flex: 1, marginLeft: 10 }}>
            <Text style={styles.existingName}>{existingAccount.account_name}</Text>
            <Text style={styles.existingMeta}>
              {[bankName(existingAccount.bank_code), existingAccount.masked_account_number].filter(Boolean).join(' • ')}
            </Text>
          </View>
          <Text style={styles.existingLabel}>Active</Text>
        </View>
      )}

      {step === 'done' && (
        <View style={styles.card}>
          <Text style={styles.doneTitle}>Bank account saved</Text>
          <Text style={styles.hint}>Your earnings will be paid to this account.</Text>
          <TouchableOpacity style={styles.btn} onPress={() => router.back()}>
            <Text style={styles.btnText}>Done</Text>
          </TouchableOpacity>
        </View>
      )}

      {step === 'form' && banksError ? (
        <View style={styles.card}>
          <Text style={styles.errorText}>{banksError}</Text>
          <TouchableOpacity style={styles.btn} onPress={() => { loadBanks().catch(() => {}); }} disabled={banksLoading}>
            {banksLoading
              ? <ActivityIndicator color="#0a0a0a" />
              : <Text style={styles.btnText}>Retry</Text>}
          </TouchableOpacity>
        </View>
      ) : null}

      {step === 'form' && !banksError && (
        <View style={styles.card}>
          <Text style={styles.label}>Your bank</Text>
          <TouchableOpacity style={styles.bankPicker} onPress={() => setShowBankList(!showBankList)} disabled={verifying}>
            <Text style={selectedBank ? styles.bankSelected : styles.bankPlaceholder}>
              {selectedBank ? selectedBank.name : 'Tap to choose your bank'}
            </Text>
            <Ionicons name={showBankList ? 'chevron-up' : 'chevron-down'} size={18} color="#9ca3af" />
          </TouchableOpacity>
          {fieldErrors.bank ? <Text style={styles.fieldError}>{fieldErrors.bank}</Text> : null}

          {showBankList && (
            <View style={styles.bankListContainer}>
              <TextInput
                style={styles.bankSearch}
                placeholder="Search banks"
                placeholderTextColor="#6b7280"
                value={bankSearch}
                onChangeText={setBankSearch}
                autoCorrect={false}
              />
              {/* A plain ScrollView + map, not a FlatList: a FlatList nested in
                  this screen's ScrollView dropped the selected bank before. */}
              <ScrollView style={{ maxHeight: 220 }} keyboardShouldPersistTaps="handled" nestedScrollEnabled>
                {filteredBanks.map((item) => (
                  <TouchableOpacity key={item.code} style={styles.bankItem} onPress={() => chooseBank(item)}>
                    <Text style={styles.bankItemText}>{item.name}</Text>
                  </TouchableOpacity>
                ))}
                {!filteredBanks.length && <Text style={styles.hint}>No bank matches that search.</Text>}
              </ScrollView>
            </View>
          )}

          {selectedBank && typesForSelected.length > 1 && (
            <>
              <Text style={[styles.label, styles.spaced]}>Account type</Text>
              <View style={styles.typeRow}>
                {typesForSelected.map((t) => (
                  <TouchableOpacity
                    key={t}
                    style={[styles.typeChip, accountType === t && styles.typeChipActive]}
                    onPress={() => setAccountType(t)}
                    disabled={verifying}
                    accessibilityRole="radio"
                    accessibilityState={{ selected: accountType === t }}
                  >
                    <Text style={[styles.typeChipText, accountType === t && styles.typeChipTextActive]}>{TYPE_LABELS[t]}</Text>
                  </TouchableOpacity>
                ))}
              </View>
            </>
          )}

          <Text style={[styles.label, styles.spaced]}>Name as it appears at your bank</Text>
          <TextInput
            style={styles.input}
            placeholder="e.g. Thandi Mokoena"
            editable={!verifying}
            placeholderTextColor="#6b7280"
            value={accountName}
            onChangeText={(v) => { setAccountName(v); setFieldErrors((f) => ({ ...f, name: '' })); }}
            autoCapitalize="words"
            autoCorrect={false}
            maxLength={100}
          />
          {fieldErrors.name ? <Text style={styles.fieldError}>{fieldErrors.name}</Text> : null}

          <Text style={[styles.label, styles.spaced]}>Account number</Text>
          <TextInput
            style={styles.input}
            placeholder="Digits only"
            editable={!verifying}
            placeholderTextColor="#6b7280"
            keyboardType="number-pad"
            value={accountNumber}
            onChangeText={(v) => { setAccountNumber(v.replace(/\D/g, '')); setFieldErrors((f) => ({ ...f, account: '' })); }}
            maxLength={20}
          />
          {fieldErrors.account ? <Text style={styles.fieldError}>{fieldErrors.account}</Text> : null}

          <Text style={[styles.label, styles.spaced]}>{usePassport ? 'Passport number' : 'SA ID number'}</Text>
          <TextInput
            style={styles.input}
            placeholder={usePassport ? 'Passport number' : '13-digit ID number'}
            editable={!verifying}
            placeholderTextColor="#6b7280"
            keyboardType={usePassport ? 'default' : 'number-pad'}
            autoCapitalize={usePassport ? 'characters' : 'none'}
            autoCorrect={false}
            autoComplete="off"
            textContentType="none"
            importantForAutofill="no"
            value={documentNumber}
            onChangeText={(v) => {
              setDocumentNumber(usePassport ? v.replace(/[^A-Za-z0-9]/g, '') : v.replace(/\D/g, ''));
              setFieldErrors((f) => ({ ...f, document: '' }));
            }}
            onBlur={checkDocumentOnBlur}
            maxLength={usePassport ? 20 : 13}
          />
          {fieldErrors.document ? <Text style={styles.fieldError}>{fieldErrors.document}</Text> : null}
          <TouchableOpacity onPress={toggleDocumentType} disabled={verifying}>
            <Text style={styles.link}>{usePassport ? 'Use my SA ID number instead' : "I don't have an SA ID: use my passport"}</Text>
          </TouchableOpacity>
          <Text style={styles.consent}>{CONSENT_TEXT}</Text>

          {formError ? <Text style={styles.errorText}>{formError}</Text> : null}

          <TouchableOpacity
            style={[styles.btn, verifying && styles.btnBusy]}
            onPress={handleVerify}
            disabled={verifying}
            accessibilityState={{ disabled: verifying, busy: verifying }}
          >
            {verifying
              ? <ActivityIndicator color="#0a0a0a" />
              : <Text style={styles.btnText}>Check with my bank</Text>}
          </TouchableOpacity>
        </View>
      )}

      {step === 'verified' && verification && (
        <View style={styles.card}>
          <View style={styles.verifiedBox}>
            <Ionicons name="checkmark-circle" size={18} color="#10b981" />
            <View style={{ flex: 1 }}>
              <Text style={styles.verifiedName}>{verification.accountName}</Text>
              <Text style={styles.existingMeta}>
                {[verification.bankName, TYPE_LABELS[verification.accountType], `••••${verification.accountNumber.slice(-4)}`].filter(Boolean).join(' • ')}
              </Text>
            </View>
          </View>
          <Text style={styles.hint}>Your bank confirmed these details.</Text>

          <Text style={[styles.label, styles.spaced]}>Confirm with your password</Text>
          <TextInput
            style={styles.input}
            placeholder="Your Flash Driver password"
            placeholderTextColor="#6b7280"
            secureTextEntry
            value={password}
            onChangeText={(v) => { setPassword(v); setFormError(''); }}
          />

          {formError ? <Text style={styles.errorText}>{formError}</Text> : null}

          <TouchableOpacity
            style={[styles.btn, styles.btnSave, saving && styles.btnBusy]}
            onPress={handleSave}
            disabled={saving}
            accessibilityState={{ disabled: saving, busy: saving }}
          >
            {saving
              ? <ActivityIndicator color="#fff" />
              : <Text style={[styles.btnText, { color: '#fff' }]}>Save & Activate</Text>}
          </TouchableOpacity>
          <TouchableOpacity onPress={startOver} disabled={saving}>
            <Text style={styles.link}>Change details</Text>
          </TouchableOpacity>
        </View>
      )}

      <Text style={styles.note}>
        Flash uses Paystack to check your bank account and to send your payouts.
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: '#0a0a0a' },
  content: { paddingBottom: 40 },
  center: { flex: 1, backgroundColor: '#0a0a0a', alignItems: 'center', justifyContent: 'center' },
  loadingText: { color: '#9ca3af', marginTop: 12 },
  header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', padding: 20, paddingTop: 60 },
  back: { width: 36, height: 36, borderRadius: 18, backgroundColor: '#1a1a1a', alignItems: 'center', justifyContent: 'center' },
  title: { color: '#fff', fontSize: 18, fontWeight: '700' },
  existingCard: { flexDirection: 'row', alignItems: 'center', backgroundColor: '#0d2818', borderRadius: 14, padding: 14, marginHorizontal: 16, marginBottom: 16, borderWidth: 1, borderColor: '#10b981' },
  existingName: { color: '#fff', fontWeight: '700', fontSize: 14 },
  existingMeta: { color: '#9ca3af', fontSize: 12, marginTop: 2 },
  existingLabel: { color: '#10b981', fontWeight: '700', fontSize: 12 },
  card: { backgroundColor: '#1a1a1a', borderRadius: 16, padding: 16, marginHorizontal: 16, marginBottom: 16, gap: 8 },
  label: { color: '#9ca3af', fontSize: 13, fontWeight: '600' },
  spaced: { marginTop: 12 },
  hint: { color: '#9ca3af', fontSize: 13, lineHeight: 18 },
  doneTitle: { color: '#10b981', fontSize: 16, fontWeight: '800' },
  bankPicker: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', backgroundColor: '#0a0a0a', borderRadius: 12, padding: 14, borderWidth: 1, borderColor: '#374151' },
  bankSelected: { color: '#fff', fontWeight: '600', flex: 1 },
  bankPlaceholder: { color: '#6b7280', flex: 1 },
  bankListContainer: { backgroundColor: '#0a0a0a', borderRadius: 12, borderWidth: 1, borderColor: '#374151', overflow: 'hidden' },
  bankSearch: { padding: 12, color: '#fff', borderBottomWidth: 0.5, borderBottomColor: '#374151' },
  bankItem: { padding: 14, borderBottomWidth: 0.5, borderBottomColor: '#1a1a1a' },
  bankItemText: { color: '#fff', fontSize: 14 },
  typeRow: { flexDirection: 'row', gap: 8 },
  typeChip: { flex: 1, paddingVertical: 12, borderRadius: 12, borderWidth: 1, borderColor: '#374151', alignItems: 'center', backgroundColor: '#0a0a0a' },
  typeChipActive: { borderColor: '#f59e0b', backgroundColor: '#2a1f05' },
  typeChipText: { color: '#9ca3af', fontWeight: '600' },
  typeChipTextActive: { color: '#f59e0b' },
  input: { backgroundColor: '#0a0a0a', borderRadius: 12, padding: 14, color: '#fff', borderWidth: 1, borderColor: '#374151', fontSize: 16 },
  fieldError: { color: '#f87171', fontSize: 12 },
  errorText: { color: '#f87171', fontSize: 13, lineHeight: 18, marginTop: 4 },
  link: { color: '#f59e0b', fontSize: 13, fontWeight: '600', marginTop: 4 },
  consent: { color: '#9ca3af', fontSize: 12, lineHeight: 17, marginTop: 4 },
  verifiedBox: { flexDirection: 'row', alignItems: 'center', gap: 8, backgroundColor: '#0d2818', padding: 12, borderRadius: 10 },
  verifiedName: { color: '#10b981', fontWeight: '700' },
  btn: { backgroundColor: '#f59e0b', borderRadius: 12, padding: 16, alignItems: 'center', marginTop: 8 },
  btnSave: { backgroundColor: '#10b981' },
  btnBusy: { opacity: 0.6 },
  btnText: { fontWeight: '800', fontSize: 15, color: '#0a0a0a' },
  note: { color: '#6b7280', fontSize: 12, textAlign: 'center', marginHorizontal: 24, marginTop: 8, lineHeight: 18 },
});
