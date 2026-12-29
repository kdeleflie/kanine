
import { Client, Appointment, Invoice, Configuration, InternalRecord, AnnualObjectiveConfig, SharedRevenueGoalDoc, SharedHiddenRevenueDoc } from '../types';
import { INITIAL_CONFIG } from '../constants';
import { set, del, get } from 'idb-keyval';
import { 
  db as fdb, 
  auth, 
  collection, 
  doc, 
  setDoc, 
  getDoc, 
  getDocs, 
  query, 
  where, 
  deleteDoc, 
  writeBatch,
  handleFirestoreError,
  OperationType,
  onSnapshot
} from '../firebase';

const KEYS = {
  CLIENTS: 'groom_clients',
  APPOINTMENTS: 'groom_appointments',
  INVOICES: 'groom_invoices',
  PRODUCT_INVOICES: 'groom_product_invoices',
  CONFIG: 'groom_config',
  AUDIT: 'groom_audit_log',
  INTERNAL_RECORDS: 'groom_internal_records',
  SHARED_GOAL: 'groom_shared_goal',
  SHARED_HIDDEN_GOAL: 'groom_shared_hidden_goal'
};

export const computeMonthlyTotalsByYear = (records: { date?: string; amount?: number }[]): Record<string, number[]> => {
  const byYear: Record<string, number[]> = {};
  records.forEach(rec => {
    const dateStr = rec?.date || '';
    if (dateStr.length < 7) return;
    const yearStr = dateStr.substring(0, 4);
    const monthNum = parseInt(dateStr.substring(5, 7), 10);
    if (!/^\d{4}$/.test(yearStr) || isNaN(monthNum) || monthNum < 1 || monthNum > 12) return;
    if (!byYear[yearStr]) {
      byYear[yearStr] = Array(12).fill(0);
    }
    byYear[yearStr][monthNum - 1] += Number(rec.amount) || 0;
  });

  Object.keys(byYear).forEach(year => {
    byYear[year] = byYear[year].map(v => Math.round(v * 100) / 100);
  });
  return byYear;
};

let lastPushedOfficialHash = '';
let lastPushedHiddenHash = '';

export interface ImportResult {
  success: boolean;
  message: string;
  logs: string[];
}

const sanitizeForFirestore = (obj: any): any => {
  if (obj === null || typeof obj !== 'object') return obj;
  if (Array.isArray(obj)) return obj.map(sanitizeForFirestore).filter(v => v !== undefined);
  
  const result: any = {};
  for (const key in obj) {
    if (obj[key] !== undefined) {
      result[key] = sanitizeForFirestore(obj[key]);
    }
  }
  return result;
};

export const db = {
  getUid: () => auth.currentUser?.uid,

  setupRealtimeSync: (onDataUpdate: () => void) => {
    const uid = db.getUid();
    if (!uid) return () => {};

    const unsubscribers: (() => void)[] = [];

    // Clients
    unsubscribers.push(onSnapshot(collection(fdb, `users/${uid}/clients`), (snap) => {
      const clients = snap.docs.map(d => d.data() as Client);
      localStorage.setItem(KEYS.CLIENTS, JSON.stringify(clients));
      onDataUpdate();
    }, (error) => console.error("Clients snapshot error:", error)));

    // Appointments
    unsubscribers.push(onSnapshot(collection(fdb, `users/${uid}/appointments`), (snap) => {
      const appts = snap.docs.map(d => d.data() as Appointment);
      localStorage.setItem(KEYS.APPOINTMENTS, JSON.stringify(appts));
      onDataUpdate();
    }, (error) => console.error("Appts snapshot error:", error)));

    // Invoices
    unsubscribers.push(onSnapshot(collection(fdb, `users/${uid}/invoices`), (snap) => {
      const invoices = snap.docs.map(d => d.data() as Invoice);
      localStorage.setItem(KEYS.INVOICES, JSON.stringify(invoices));
      onDataUpdate();
    }, (error) => console.error("Invoices snapshot error:", error)));

    // Product Invoices
    unsubscribers.push(onSnapshot(collection(fdb, `users/${uid}/productInvoices`), (snap) => {
      const pInvoices = snap.docs.map(d => d.data());
      localStorage.setItem(KEYS.PRODUCT_INVOICES, JSON.stringify(pInvoices));
      onDataUpdate();
    }, (error) => console.error("Product Invoices snapshot error:", error)));

    // Internal Records
    unsubscribers.push(onSnapshot(collection(fdb, `users/${uid}/internalRecords`), (snap) => {
      const iRecords = snap.docs.map(d => d.data() as InternalRecord);
      localStorage.setItem(KEYS.INTERNAL_RECORDS, JSON.stringify(iRecords));
      onDataUpdate();
    }, (error) => console.error("Internal Records snapshot error:", error)));

    return () => {
      unsubscribers.forEach(unsub => unsub());
    };
  },

  logAction: (action: string, details: string, undoData?: any) => {
    try {
      const auditStr = localStorage.getItem(KEYS.AUDIT);
      const audit = auditStr ? JSON.parse(auditStr) : [];
      audit.unshift({
        id: Math.random().toString(36).substr(2, 9),
        timestamp: new Date().toISOString(),
        action,
        details,
        undoData
      });
      localStorage.setItem(KEYS.AUDIT, JSON.stringify(audit.slice(0, 100)));
    } catch (e) {}
  },

  undoAction: (auditId: string): boolean => {
    const auditStr = localStorage.getItem(KEYS.AUDIT);
    if (!auditStr) return false;
    const audit = JSON.parse(auditStr);
    const entryIndex = audit.findIndex((a: any) => a.id === auditId);
    if (entryIndex === -1) return false;
    const entry = audit[entryIndex];
    if (!entry.undoData) return false;

    if (entry.action === "Suppression Client" || entry.action === "Suppression Client Totale") {
      db.saveClient(entry.undoData.client);
      if (entry.undoData.appointments) {
        entry.undoData.appointments.forEach((a: any) => db.saveAppointment(a));
      }
      if (entry.undoData.invoices) {
        entry.undoData.invoices.forEach((i: any) => db.saveInvoice(i));
      }
    } else if (entry.action === "Suppression Facture") {
      db.saveInvoice(entry.undoData.invoice);
      if (entry.undoData.appointment) {
        db.saveAppointment(entry.undoData.appointment);
      }
    } else if (entry.action === "Suppression Rendez-vous") {
      db.saveAppointment(entry.undoData.appointment);
    }

    // Remove the audit entry or mark it as undone
    audit.splice(entryIndex, 1);
    localStorage.setItem(KEYS.AUDIT, JSON.stringify(audit));
    return true;
  },

  getInternalRecords: (): InternalRecord[] => {
    try {
      const dataStr = localStorage.getItem(KEYS.INTERNAL_RECORDS);
      return dataStr ? JSON.parse(dataStr) : [];
    } catch { return []; }
  },

  addInternalRecord: async (record: Omit<InternalRecord, 'id'>) => {
    const records = db.getInternalRecords();
    const newRecord = { ...record, id: Math.random().toString(36).substr(2, 9) };
    records.push(newRecord);
    localStorage.setItem(KEYS.INTERNAL_RECORDS, JSON.stringify(records));

    const uid = db.getUid();
    if (uid) {
      const path = `users/${uid}/internalRecords/${newRecord.id}`;
      try {
        await setDoc(doc(fdb, `users/${uid}/internalRecords`, newRecord.id), sanitizeForFirestore({
          ...newRecord,
          uid,
          updatedAt: new Date().toISOString()
        }));
      } catch (e) {
        handleFirestoreError(e, OperationType.WRITE, path);
      }
      void db.syncKanineRevenueTotals();
    }
  },

  deleteInternalRecord: async (id: string) => {
    const records = db.getInternalRecords();
    const filtered = records.filter(r => r.id !== id);
    localStorage.setItem(KEYS.INTERNAL_RECORDS, JSON.stringify(filtered));

    const uid = db.getUid();
    if (uid) {
      const path = `users/${uid}/internalRecords/${id}`;
      try {
        await deleteDoc(doc(fdb, `users/${uid}/internalRecords`, id));
      } catch (e) {
        handleFirestoreError(e, OperationType.DELETE, path);
      }
      void db.syncKanineRevenueTotals();
    }
  },

  getAuditLog: (): any[] => {
    try {
      const auditStr = localStorage.getItem(KEYS.AUDIT);
      return auditStr ? JSON.parse(auditStr) : [];
    } catch { return []; }
  },

  getConfig: (): Configuration & { logo?: string } => {
    try {
      const data = localStorage.getItem(KEYS.CONFIG);
      return data ? JSON.parse(data) : INITIAL_CONFIG;
    } catch { return INITIAL_CONFIG; }
  },
  
  saveConfig: async (config: any) => {
    localStorage.setItem(KEYS.CONFIG, JSON.stringify(config));
    const uid = db.getUid();
    if (uid) {
      const path = `users/${uid}`;
      try {
        await setDoc(doc(fdb, 'users', uid), sanitizeForFirestore({ 
          uid, 
          email: auth.currentUser?.email,
          config,
          lastSync: new Date().toISOString()
        }), { merge: true });
      } catch (e) { 
        handleFirestoreError(e, OperationType.WRITE, path);
      }
    }
  },

  updateConfigItems: (key: keyof Configuration, items: string[]) => {
    const config = db.getConfig();
    (config as any)[key] = items;
    db.saveConfig(config);
  },

  getClients: (): Client[] => {
    try {
      const data = localStorage.getItem(KEYS.CLIENTS);
      const parsed = data ? JSON.parse(data) : [];
      const clients = Array.isArray(parsed) ? parsed : [];
      // Deduplicate by ID
      return Array.from(new Map(clients.map(item => [item.id, item])).values());
    } catch { return []; }
  },

  saveClient: async (client: Client): Promise<boolean> => {
    try {
      const clients = db.getClients();
      const index = clients.findIndex(c => c.id === client.id);
      
      // Handle photoProfile separately
      let clientToSave = { ...client };
      if (client.photoProfile && client.photoProfile.startsWith('data:image/')) {
        const photoKey = `photo_client_${client.id}`;
        await set(photoKey, client.photoProfile);
        clientToSave.photoProfile = photoKey;
      }

      if (index >= 0) clients[index] = clientToSave;
      else clients.push(clientToSave);
      
      localStorage.setItem(KEYS.CLIENTS, JSON.stringify(clients));

      // Firebase Sync
      const uid = db.getUid();
      if (uid) {
        const path = `users/${uid}/clients/${client.id}`;
        try {
          const docData = sanitizeForFirestore({
            ...clientToSave,
            uid,
            updatedAt: new Date().toISOString()
          });
          console.log("Writing client to Firestore at path:", path, docData);
          await setDoc(doc(fdb, `users/${uid}/clients`, client.id), docData);
          console.log("Successfully wrote client to Firestore.");
        } catch (e) { 
          console.error("Firestore write error for client:", e);
          handleFirestoreError(e, OperationType.WRITE, path);
        }
      } else {
        console.warn("Cannot save client to Firestore: UID is undefined.");
      }

      return true;
    } catch (e) {
      console.error("Failed to save client:", e);
      return false;
    }
  },

  deleteClient: async (id: string, deleteEverything: boolean = true) => {
    const clients = db.getClients();
    const clientToDelete = clients.find(c => c.id === id);
    if (!clientToDelete) return false;

    const newClients = clients.filter(c => c.id !== id);
    localStorage.setItem(KEYS.CLIENTS, JSON.stringify(newClients));

    const uid = db.getUid();
    if (uid) {
      const path = `users/${uid}/clients/${id}`;
      try {
        await deleteDoc(doc(fdb, `users/${uid}/clients`, id));
      } catch (e) { 
        handleFirestoreError(e, OperationType.DELETE, path);
      }
    }

    if (deleteEverything) {
        const appts = db.getAppointments();
        const apptsToDelete = appts.filter(a => a.clientId === id);
        
        const invoices = db.getInvoices();
        const invoicesToDelete = invoices.filter(i => i.clientId === id);

        const newAppts = appts.filter(a => a.clientId !== id);
        const newInvoices = invoices.filter(i => i.clientId !== id);

        localStorage.setItem(KEYS.APPOINTMENTS, JSON.stringify(newAppts));
        localStorage.setItem(KEYS.INVOICES, JSON.stringify(newInvoices));

        if (uid) {
          try {
            const batch = writeBatch(fdb);
            apptsToDelete.forEach(a => batch.delete(doc(fdb, `users/${uid}/appointments`, a.id)));
            invoicesToDelete.forEach(i => batch.delete(doc(fdb, `users/${uid}/invoices`, i.id)));
            await batch.commit();
          } catch (e) { 
            handleFirestoreError(e, OperationType.WRITE, `users/${uid}/batch-delete`);
          }
        }
        
        db.logAction("Suppression Client Totale", `ID: ${id} (${clientToDelete.name})`, {
            client: clientToDelete,
            appointments: apptsToDelete,
            invoices: invoicesToDelete
        });
    } else {
        db.logAction("Suppression Client", `ID: ${id} (${clientToDelete.name})`, {
            client: clientToDelete
        });
    }
    return true;
  },

  getAppointments: (): Appointment[] => {
    try {
      const data = localStorage.getItem(KEYS.APPOINTMENTS);
      const parsed = data ? JSON.parse(data) : [];
      const appts = Array.isArray(parsed) ? parsed : [];
      // Deduplicate by ID
      return Array.from(new Map(appts.map(item => [item.id, item])).values());
    } catch { return []; }
  },

  saveAppointment: async (appt: Appointment): Promise<boolean> => {
    try {
      const appts = db.getAppointments();
      const index = appts.findIndex(a => a.id === appt.id);
      
      let apptToSave = { ...appt };

      if (appt.photoBefore && appt.photoBefore.startsWith('data:image/')) {
        const photoKey = `photo_before_${appt.id}`;
        await set(photoKey, appt.photoBefore);
        apptToSave.photoBefore = photoKey;
      }

      if (appt.photoAfter && appt.photoAfter.startsWith('data:image/')) {
        const photoKey = `photo_after_${appt.id}`;
        await set(photoKey, appt.photoAfter);
        apptToSave.photoAfter = photoKey;
      }

      if (index >= 0) appts[index] = apptToSave;
      else appts.push(apptToSave);
      
      localStorage.setItem(KEYS.APPOINTMENTS, JSON.stringify(appts));

      const uid = db.getUid();
      if (uid) {
        const path = `users/${uid}/appointments/${appt.id}`;
        try {
          await setDoc(doc(fdb, `users/${uid}/appointments`, appt.id), sanitizeForFirestore({
            ...apptToSave,
            uid,
            updatedAt: new Date().toISOString()
          }));
        } catch (e) { 
          handleFirestoreError(e, OperationType.WRITE, path);
        }
      }

      return true;
    } catch (e) {
      console.error("Failed to save appointment:", e);
      return false;
    }
  },

  deleteAppointment: async (id: string) => {
    const appts = db.getAppointments();
    const apptToDelete = appts.find(a => a.id === id);
    if (!apptToDelete) return;

    const newAppts = appts.filter(a => a.id !== id);
    localStorage.setItem(KEYS.APPOINTMENTS, JSON.stringify(newAppts));

    const uid = db.getUid();
    if (uid) {
      const path = `users/${uid}/appointments/${id}`;
      try {
        await deleteDoc(doc(fdb, `users/${uid}/appointments`, id));
      } catch (e) { 
        handleFirestoreError(e, OperationType.DELETE, path);
      }
    }

    db.logAction("Suppression Rendez-vous", `ID: ${id} (${apptToDelete.petName})`, {
      appointment: apptToDelete
    });
  },

  getInvoices: (): Invoice[] => {
    try {
      const data = localStorage.getItem(KEYS.INVOICES);
      const parsed = data ? JSON.parse(data) : [];
      const invoices = Array.isArray(parsed) ? parsed : [];
      // Deduplicate by ID
      return Array.from(new Map(invoices.map(item => [item.id, item])).values());
    } catch { return []; }
  },

  saveInvoice: async (invoice: Invoice): Promise<boolean> => {
    try {
      const invoices = db.getInvoices();
      const index = invoices.findIndex(i => i.id === invoice.id);
      if (index >= 0) {
        invoices[index] = invoice;
      } else {
        invoices.push(invoice);
      }
      localStorage.setItem(KEYS.INVOICES, JSON.stringify(invoices));

      const uid = db.getUid();
      if (uid) {
        const path = `users/${uid}/invoices/${invoice.id}`;
        try {
          await setDoc(doc(fdb, `users/${uid}/invoices`, invoice.id), sanitizeForFirestore({
            ...invoice,
            uid,
            updatedAt: new Date().toISOString()
          }));
        } catch (e) { 
          handleFirestoreError(e, OperationType.WRITE, path);
        }
        void db.syncKanineRevenueTotals();
      }
      return true;
    } catch (e) {
      return false;
    }
  },

  deleteInvoice: async (id: string) => {
    const invoices = db.getInvoices();
    const invoiceToDelete = invoices.find(i => i.id === id);
    if (!invoiceToDelete) return;

    const newInvoices = invoices.filter(i => i.id !== id);
    localStorage.setItem(KEYS.INVOICES, JSON.stringify(newInvoices));

    const uid = db.getUid();
    if (uid) {
      const path = `users/${uid}/invoices/${id}`;
      try {
        await deleteDoc(doc(fdb, `users/${uid}/invoices`, id));
      } catch (e) { 
        handleFirestoreError(e, OperationType.DELETE, path);
      }
      void db.syncKanineRevenueTotals();
    }

    // Restore appointment status to pending
    let apptToRestore = null;
    if (invoiceToDelete.appointmentId) {
      const appts = db.getAppointments();
      const apptIndex = appts.findIndex(a => a.id === invoiceToDelete.appointmentId);
      if (apptIndex >= 0) {
        appts[apptIndex].status = 'pending';
        apptToRestore = { ...appts[apptIndex], status: 'invoiced' }; // previous state
        localStorage.setItem(KEYS.APPOINTMENTS, JSON.stringify(appts));
        
        if (uid) {
          try {
            await setDoc(doc(fdb, `users/${uid}/appointments`, appts[apptIndex].id), sanitizeForFirestore({
              ...appts[apptIndex],
              uid,
              updatedAt: new Date().toISOString()
            }));
          } catch (e) {}
        }
      }
    }

    db.logAction("Suppression Facture", `ID: ${id} (${invoiceToDelete.number})`, {
      invoice: invoiceToDelete,
      appointment: apptToRestore
    });
  },

  updateInvoice: async (invoice: Invoice) => {
    const invoices = db.getInvoices();
    const index = invoices.findIndex(i => i.id === invoice.id);
    if (index >= 0) {
      invoices[index] = invoice;
      localStorage.setItem(KEYS.INVOICES, JSON.stringify(invoices));

      const uid = db.getUid();
      if (uid) {
        const path = `users/${uid}/invoices/${invoice.id}`;
        try {
          await setDoc(doc(fdb, `users/${uid}/invoices`, invoice.id), sanitizeForFirestore({
            ...invoice,
            uid,
            updatedAt: new Date().toISOString()
          }));
        } catch (e) {
          handleFirestoreError(e, OperationType.WRITE, path);
        }
        void db.syncKanineRevenueTotals();
      }
    }
  },

  getNextInvoiceNumber: (dateStr?: string): string => {
    const invoices = db.getInvoices();
    const date = dateStr ? new Date(dateStr) : new Date();
    const year = date.getFullYear();
    const yearInvoices = invoices.filter(i => i.number.startsWith(`F${year}`));
    const nextNum = yearInvoices.length + 1;
    return `F${year}-${nextNum.toString().padStart(4, '0')}`;
  },

  getProductInvoices: (): any[] => {
    try {
      const data = localStorage.getItem(KEYS.PRODUCT_INVOICES);
      const parsed = data ? JSON.parse(data) : [];
      const invoices = Array.isArray(parsed) ? parsed : [];
      // Deduplicate by ID
      return Array.from(new Map(invoices.map(item => [item.id, item])).values());
    } catch { return []; }
  },

  saveProductInvoice: async (invoice: any): Promise<boolean> => {
    try {
      const invoices = db.getProductInvoices();
      const index = invoices.findIndex(i => i.id === invoice.id);
      if (index >= 0) {
        invoices[index] = invoice;
      } else {
        invoices.push(invoice);
      }
      localStorage.setItem(KEYS.PRODUCT_INVOICES, JSON.stringify(invoices));

      const uid = db.getUid();
      if (uid) {
        const path = `users/${uid}/productInvoices/${invoice.id}`;
        try {
          await setDoc(doc(fdb, `users/${uid}/productInvoices`, invoice.id), sanitizeForFirestore({
            ...invoice,
            uid,
            updatedAt: new Date().toISOString()
          }));
        } catch (e) {
          handleFirestoreError(e, OperationType.WRITE, path);
        }
        void db.syncKanineRevenueTotals();
      }
      return true;
    } catch (e) {
      return false;
    }
  },

  deleteProductInvoice: async (id: string) => {
    const invoices = db.getProductInvoices();
    const invoiceToDelete = invoices.find(i => i.id === id);
    if (!invoiceToDelete) return;

    const newInvoices = invoices.filter(i => i.id !== id);
    localStorage.setItem(KEYS.PRODUCT_INVOICES, JSON.stringify(newInvoices));

    const uid = db.getUid();
    if (uid) {
      const path = `users/${uid}/productInvoices/${id}`;
      try {
        await deleteDoc(doc(fdb, `users/${uid}/productInvoices`, id));
      } catch (e) {
        handleFirestoreError(e, OperationType.DELETE, path);
      }
      void db.syncKanineRevenueTotals();
    }

    db.logAction("Suppression Facture Boutique", `ID: ${id} (${invoiceToDelete.number})`, {
      invoice: invoiceToDelete
    });
  },

  getNextProductInvoiceNumber: (dateStr?: string): string => {
    const invoices = db.getProductInvoices();
    const date = dateStr ? new Date(dateStr) : new Date();
    const year = date.getFullYear();
    const yearInvoices = invoices.filter(i => i.number.startsWith(`P${year}`));
    const nextNum = yearInvoices.length + 1;
    return `P${year}-${nextNum.toString().padStart(4, '0')}`;
  },

  migrateToFirebase: async (progressCallback: (msg: string) => void): Promise<boolean> => {
    const uid = db.getUid();
    if (!uid) {
      progressCallback("Erreur: Utilisateur non connecté");
      return false;
    }

    try {
      progressCallback("Début de la migration...");
      
      // Config
      progressCallback("Migration de la configuration...");
      await db.saveConfig(db.getConfig());

      // Clients
      const clients = db.getClients();
      progressCallback(`Migration de ${clients.length} clients...`);
      for (const client of clients) {
        // Resolve photo from IndexedDB if needed
        const clientToMigrate = { ...client };
        if (client.photoProfile && client.photoProfile.startsWith('photo_client_')) {
          clientToMigrate.photoProfile = await get(client.photoProfile);
        }
        const success = await db.saveClient(clientToMigrate);
        if (!success) throw new Error(`Échec de sauvegarde du client ${client.name}`);
      }

      // Appointments
      const appts = db.getAppointments();
      progressCallback(`Migration de ${appts.length} rendez-vous...`);
      for (const appt of appts) {
        const apptToMigrate = { ...appt };
        if (appt.photoBefore && appt.photoBefore.startsWith('photo_before_')) apptToMigrate.photoBefore = await get(appt.photoBefore);
        if (appt.photoAfter && appt.photoAfter.startsWith('photo_after_')) apptToMigrate.photoAfter = await get(appt.photoAfter);
        const success = await db.saveAppointment(apptToMigrate);
        if (!success) throw new Error(`Échec de sauvegarde du rendez-vous`);
      }

      // Invoices
      const invoices = db.getInvoices();
      progressCallback(`Migration de ${invoices.length} factures...`);
      for (const inv of invoices) {
         const success = await db.saveInvoice(inv);
         if (!success) throw new Error(`Échec de sauvegarde de la facture`);
      }

      // Product Invoices
      const pInvoices = db.getProductInvoices();
      progressCallback(`Migration de ${pInvoices.length} factures produits...`);
      for (const pinv of pInvoices) {
        const success = await db.saveProductInvoice(pinv);
        if (!success) throw new Error(`Échec de sauvegarde de la facture produit`);
      }

      // Internal Records
      const iRecords = db.getInternalRecords();
      if (iRecords.length > 0) {
        progressCallback(`Migration de ${iRecords.length} entrées cachées...`);
        for (const rec of iRecords) {
          const path = `users/${uid}/internalRecords/${rec.id}`;
          try {
            await setDoc(doc(fdb, `users/${uid}/internalRecords`, rec.id), sanitizeForFirestore({
              ...rec,
              uid,
              updatedAt: new Date().toISOString()
            }));
          } catch (e) {
            handleFirestoreError(e, OperationType.WRITE, path);
          }
        }
      }

      progressCallback("Migration terminée avec succès !");
      return true;
    } catch (e: any) {
      progressCallback(`Erreur pendant la migration: ${e.message}`);
      return false;
    }
  },

  syncFromCloud: async (progressCallback?: (msg: string) => void): Promise<boolean> => {
    const uid = db.getUid();
    if (!uid) {
      if (progressCallback) progressCallback("Erreur: Utilisateur non connecté");
      return false;
    }

    try {
      if (progressCallback) progressCallback("Récupération depuis Firebase...");
      
      const configDoc = await getDoc(doc(fdb, 'users', uid));
      if (configDoc.exists()) {
        const data = configDoc.data();
        if (data.config) {
          localStorage.setItem(KEYS.CONFIG, JSON.stringify(data.config));
        }
      }

      const clientsSnap = await getDocs(collection(fdb, `users/${uid}/clients`));
      const clients = clientsSnap.docs.map(d => d.data() as Client);
      localStorage.setItem(KEYS.CLIENTS, JSON.stringify(clients));

      const apptsSnap = await getDocs(collection(fdb, `users/${uid}/appointments`));
      const appts = apptsSnap.docs.map(d => d.data() as Appointment);
      localStorage.setItem(KEYS.APPOINTMENTS, JSON.stringify(appts));

      const invoicesSnap = await getDocs(collection(fdb, `users/${uid}/invoices`));
      const invoices = invoicesSnap.docs.map(d => d.data() as Invoice);
      localStorage.setItem(KEYS.INVOICES, JSON.stringify(invoices));

      const pInvoicesSnap = await getDocs(collection(fdb, `users/${uid}/productInvoices`));
      const pInvoices = pInvoicesSnap.docs.map(d => d.data());
      localStorage.setItem(KEYS.PRODUCT_INVOICES, JSON.stringify(pInvoices));

      const iRecordsSnap = await getDocs(collection(fdb, `users/${uid}/internalRecords`));
      const iRecords = iRecordsSnap.docs.map(d => d.data() as InternalRecord);
      localStorage.setItem(KEYS.INTERNAL_RECORDS, JSON.stringify(iRecords));

      try {
        const sharedGoalSnap = await getDoc(doc(fdb, `users/${uid}/sharedGoals`, 'revenue'));
        if (sharedGoalSnap.exists()) {
          localStorage.setItem(KEYS.SHARED_GOAL, JSON.stringify(sharedGoalSnap.data()));
        }
        const sharedHiddenSnap = await getDoc(doc(fdb, `users/${uid}/sharedGoals`, 'hiddenRevenue'));
        if (sharedHiddenSnap.exists()) {
          localStorage.setItem(KEYS.SHARED_HIDDEN_GOAL, JSON.stringify(sharedHiddenSnap.data()));
        }
      } catch (goalErr) {
        console.warn("Shared goals fetch skipped:", goalErr);
      }

      // Ensure Ka'nine's monthly aggregates are synchronized if out of date
      void db.syncKanineRevenueTotals();

      if (progressCallback) progressCallback("Synchronisation Cloud terminée !");
      return true;
    } catch (e: any) {
      console.error("syncFromCloud FATAL ERROR:", e);
      if (progressCallback) progressCallback(`Erreur sync: ${e.message}`);
      return false;
    }
  },

  getSharedGoal: (): SharedRevenueGoalDoc | null => {
    try {
      const data = localStorage.getItem(KEYS.SHARED_GOAL);
      return data ? (JSON.parse(data) as SharedRevenueGoalDoc) : null;
    } catch {
      return null;
    }
  },

  getSharedHiddenGoal: (): SharedHiddenRevenueDoc | null => {
    try {
      const data = localStorage.getItem(KEYS.SHARED_HIDDEN_GOAL);
      return data ? (JSON.parse(data) as SharedHiddenRevenueDoc) : null;
    } catch {
      return null;
    }
  },

  subscribeSharedGoals: (
    onOfficial: (docData: SharedRevenueGoalDoc | null) => void,
    onHidden?: (docData: SharedHiddenRevenueDoc | null) => void
  ) => {
    const uid = db.getUid();
    if (!uid) return () => {};

    const unsubs: (() => void)[] = [];

    unsubs.push(
      onSnapshot(
        doc(fdb, `users/${uid}/sharedGoals`, 'revenue'),
        (snap) => {
          const data = snap.exists() ? (snap.data() as SharedRevenueGoalDoc) : null;
          if (data) {
            localStorage.setItem(KEYS.SHARED_GOAL, JSON.stringify(data));
          } else {
            localStorage.removeItem(KEYS.SHARED_GOAL);
          }
          onOfficial(data);
        },
        (error) => {
          console.error("Shared goal snapshot error:", error);
        }
      )
    );

    if (onHidden) {
      unsubs.push(
        onSnapshot(
          doc(fdb, `users/${uid}/sharedGoals`, 'hiddenRevenue'),
          (snap) => {
            const data = snap.exists() ? (snap.data() as SharedHiddenRevenueDoc) : null;
            if (data) {
              localStorage.setItem(KEYS.SHARED_HIDDEN_GOAL, JSON.stringify(data));
            } else {
              localStorage.removeItem(KEYS.SHARED_HIDDEN_GOAL);
            }
            onHidden(data);
          },
          (error) => {
            console.error("Shared hidden goal snapshot error:", error);
          }
        )
      );
    }

    return () => {
      unsubs.forEach(u => u());
    };
  },

  saveSharedGoalConfig: async (year: number, config: AnnualObjectiveConfig): Promise<boolean> => {
    const uid = db.getUid();
    const yearKey = String(year);
    const nowIso = new Date().toISOString();
    const normalizedConfig: AnnualObjectiveConfig = {
      amount: Math.max(0, Math.round((Number(config.amount) || 0) * 100) / 100),
      monthlyPct: config.monthlyPct.map(v => Math.round((Number(v) || 0) * 100) / 100),
      warningPct: Math.min(100, Math.max(10, Math.round(Number(config.warningPct) || 85))),
      updatedAt: nowIso
    };

    // Update local cache immediately
    const existing = db.getSharedGoal();
    const mergedLocal: SharedRevenueGoalDoc = {
      ...(existing || { uid: uid || '' }),
      uid: uid || existing?.uid || '',
      annualTargets: {
        ...(existing?.annualTargets || {}),
        [yearKey]: normalizedConfig
      },
      updatedAt: nowIso
    };
    localStorage.setItem(KEYS.SHARED_GOAL, JSON.stringify(mergedLocal));

    if (!uid) return true;

    const path = `users/${uid}/sharedGoals/revenue`;
    try {
      await setDoc(
        doc(fdb, `users/${uid}/sharedGoals`, 'revenue'),
        sanitizeForFirestore({
          uid,
          annualTargets: {
            [yearKey]: normalizedConfig
          },
          updatedAt: nowIso
        }),
        { merge: true }
      );
      return true;
    } catch (e) {
      handleFirestoreError(e, OperationType.WRITE, path);
      return false;
    }
  },

  syncKanineRevenueTotals: async (force = false): Promise<void> => {
    const uid = db.getUid();
    if (!uid) return;

    const nowIso = new Date().toISOString();

    // 1. Official totals (Services + Boutique)
    const officialTotals = computeMonthlyTotalsByYear([
      ...db.getInvoices(),
      ...db.getProductInvoices()
    ]);
    const officialHash = JSON.stringify(officialTotals);
    const cachedOfficialKanine = db.getSharedGoal()?.sites?.kanine;
    const cachedOfficialHash = cachedOfficialKanine ? JSON.stringify(cachedOfficialKanine) : '';

    if (force || (officialHash !== lastPushedOfficialHash && officialHash !== cachedOfficialHash)) {
      const path = `users/${uid}/sharedGoals/revenue`;
      try {
        await setDoc(
          doc(fdb, `users/${uid}/sharedGoals`, 'revenue'),
          sanitizeForFirestore({
            uid,
            sites: { kanine: officialTotals },
            updatedAt: nowIso
          }),
          { merge: true }
        );
        lastPushedOfficialHash = officialHash;
        const existing = db.getSharedGoal();
        localStorage.setItem(
          KEYS.SHARED_GOAL,
          JSON.stringify({
            ...(existing || { uid }),
            uid,
            sites: { ...(existing?.sites || {}), kanine: officialTotals },
            updatedAt: nowIso
          })
        );
      } catch (e) {
        console.error("Failed to sync Ka'nine official revenue totals:", e);
      }
    }

    // 2. Hidden totals (Internal records)
    const hiddenTotals = computeMonthlyTotalsByYear(db.getInternalRecords());
    const hiddenHash = JSON.stringify(hiddenTotals);
    const cachedHiddenKanine = db.getSharedHiddenGoal()?.sites?.kanine;
    const cachedHiddenHash = cachedHiddenKanine ? JSON.stringify(cachedHiddenKanine) : '';

    if (force || (hiddenHash !== lastPushedHiddenHash && hiddenHash !== cachedHiddenHash)) {
      try {
        await setDoc(
          doc(fdb, `users/${uid}/sharedGoals`, 'hiddenRevenue'),
          sanitizeForFirestore({
            uid,
            sites: { kanine: hiddenTotals },
            updatedAt: nowIso
          }),
          { merge: true }
        );
        lastPushedHiddenHash = hiddenHash;
        const existingHidden = db.getSharedHiddenGoal();
        localStorage.setItem(
          KEYS.SHARED_HIDDEN_GOAL,
          JSON.stringify({
            ...(existingHidden || { uid }),
            uid,
            sites: { ...(existingHidden?.sites || {}), kanine: hiddenTotals },
            updatedAt: nowIso
          })
        );
      } catch (e) {
        console.error("Failed to sync Ka'nine hidden revenue totals:", e);
      }
    }
  },

  exportAsJSON: async (options?: { excludePhotos?: boolean, photosOnly?: boolean }) => {
    const clients = db.getClients();
    const appointments = db.getAppointments();
    
    let exportedClients: any[] = [];
    let exportedAppts: any[] = [];

    if (options?.photosOnly) {
      // Export ONLY photos (as base64)
      exportedClients = await Promise.all(clients.map(async c => {
        if (c.photoProfile && c.photoProfile.startsWith('photo_client_')) {
          try {
            const base64 = await get(c.photoProfile);
            return { id: c.id, photoProfile: base64 };
          } catch (e) { return { id: c.id }; }
        }
        return { id: c.id };
      }));

      exportedAppts = await Promise.all(appointments.map(async a => {
        let photos: any = { id: a.id };
        if (a.photoBefore && a.photoBefore.startsWith('photo_before_')) {
          try {
            const base64 = await get(a.photoBefore);
            if (base64) photos.photoBefore = base64;
          } catch (e) {}
        }
        if (a.photoAfter && a.photoAfter.startsWith('photo_after_')) {
          try {
            const base64 = await get(a.photoAfter);
            if (base64) photos.photoAfter = base64;
          } catch (e) {}
        }
        return photos;
      }));
    } else if (options?.excludePhotos) {
      exportedClients = clients.map(c => {
        const { photoProfile, ...rest } = c;
        return rest;
      });
      exportedAppts = appointments.map(a => {
        const { photoBefore, photoAfter, ...rest } = a;
        return rest;
      });
    } else {
      exportedClients = await Promise.all(clients.map(async c => {
        if (c.photoProfile && c.photoProfile.startsWith('photo_client_')) {
          try {
            const base64 = await get(c.photoProfile);
            return { ...c, photoProfile: base64 || c.photoProfile };
          } catch (e) { return c; }
        }
        return c;
      }));

      exportedAppts = await Promise.all(appointments.map(async a => {
        let newA = { ...a };
        if (newA.photoBefore && newA.photoBefore.startsWith('photo_before_')) {
          try {
            const base64 = await get(newA.photoBefore);
            if (base64) newA.photoBefore = base64;
          } catch (e) {}
        }
        if (newA.photoAfter && newA.photoAfter.startsWith('photo_after_')) {
          try {
            const base64 = await get(newA.photoAfter);
            if (base64) newA.photoAfter = base64;
          } catch (e) {}
        }
        return newA;
      }));
    }

    const data = {
      type: options?.photosOnly ? 'photos' : (options?.excludePhotos ? 'partial' : 'full'),
      timestamp: new Date().toISOString(),
      clients: exportedClients,
      appointments: exportedAppts,
      invoices: options?.photosOnly ? [] : db.getInvoices(),
      productInvoices: options?.photosOnly ? [] : db.getProductInvoices(),
      internalRecords: options?.photosOnly ? [] : db.getInternalRecords(),
      config: options?.photosOnly ? null : db.getConfig()
    };

    return JSON.stringify(data, null, 2);
  },

  deleteAuditLogEntry: (id: string) => {
    const auditStr = localStorage.getItem(KEYS.AUDIT);
    if (!auditStr) return;
    const audit = JSON.parse(auditStr);
    const newAudit = audit.filter((a: any) => a.id !== id);
    localStorage.setItem(KEYS.AUDIT, JSON.stringify(newAudit));
  },

  importFullData: async (jsonString: string): Promise<ImportResult> => {
    const logs: string[] = [];
    const log = (msg: string) => logs.push(`[${new Date().toLocaleTimeString()}] ${msg}`);

    try {
      const rawSize = (jsonString.length / 1024 / 1024).toFixed(2);
      log(`Fichier chargé : ${rawSize} Mo`);

      if (!jsonString || jsonString.trim() === "") throw new Error("Le contenu est vide.");

      log("Analyse du JSON...");
      const data = JSON.parse(jsonString.trim());
      const backupType = data.type || 'full';
      log(`Type de sauvegarde détecté : ${backupType}`);
      
      log("Validation des données...");
      if (!data.clients || !Array.isArray(data.clients)) throw new Error("Format invalide (Données clients manquantes).");

      if (backupType === 'photos') {
        log("Mode Fusion : Importation des photos uniquement...");
        const currentClients = db.getClients();
        const currentAppts = db.getAppointments();

        let updatedCount = 0;

        // Merge photos into clients
        for (const exportedClient of data.clients) {
          if (exportedClient.photoProfile && exportedClient.photoProfile.startsWith('data:image/')) {
            const photoKey = `photo_client_${exportedClient.id}`;
            await set(photoKey, exportedClient.photoProfile);
            
            const clientIndex = currentClients.findIndex(c => c.id === exportedClient.id);
            if (clientIndex !== -1) {
              currentClients[clientIndex].photoProfile = photoKey;
              updatedCount++;
            }
          }
        }

        // Merge photos into appointments
        for (const exportedAppt of (data.appointments || [])) {
          const apptIndex = currentAppts.findIndex(a => a.id === exportedAppt.id);
          if (apptIndex !== -1) {
            if (exportedAppt.photoBefore && exportedAppt.photoBefore.startsWith('data:image/')) {
              const photoKey = `photo_appt_before_${exportedAppt.id}`;
              await set(photoKey, exportedAppt.photoBefore);
              currentAppts[apptIndex].photoBefore = photoKey;
              updatedCount++;
            }
            if (exportedAppt.photoAfter && exportedAppt.photoAfter.startsWith('data:image/')) {
              const photoKey = `photo_appt_after_${exportedAppt.id}`;
              await set(photoKey, exportedAppt.photoAfter);
              currentAppts[apptIndex].photoAfter = photoKey;
              updatedCount++;
            }
          }
        }

        log(`Fusion terminée : ${updatedCount} photos restaurées.`);
        localStorage.setItem(KEYS.CLIENTS, JSON.stringify(currentClients));
        localStorage.setItem(KEYS.APPOINTMENTS, JSON.stringify(currentAppts));
        
        return { success: true, message: `Fusion des photos réussie (${updatedCount} photos)`, logs };
      }

      log("Extraction et sauvegarde des photos...");
      const clientsToSave = await Promise.all(data.clients.map(async (c: any) => {
        if (c.photoProfile && c.photoProfile.startsWith('data:image/')) {
          const photoKey = `photo_client_${c.id}`;
          try {
            await set(photoKey, c.photoProfile);
            return { ...c, photoProfile: photoKey };
          } catch (e) {
            log(`Erreur sauvegarde photo client ${c.id}`);
            return c;
          }
        }
        return c;
      }));

      const apptsToSave = await Promise.all((data.appointments || []).map(async (a: any) => {
        let newA = { ...a };
        if (newA.photoBefore && newA.photoBefore.startsWith('data:image/')) {
          const photoKey = `photo_appt_before_${newA.id}`;
          try {
            await set(photoKey, newA.photoBefore);
            newA.photoBefore = photoKey;
          } catch (e) { log(`Erreur sauvegarde photo avant rdv ${newA.id}`); }
        }
        if (newA.photoAfter && newA.photoAfter.startsWith('data:image/')) {
          const photoKey = `photo_appt_after_${newA.id}`;
          try {
            await set(photoKey, newA.photoAfter);
            newA.photoAfter = photoKey;
          } catch (e) { log(`Erreur sauvegarde photo après rdv ${newA.id}`); }
        }
        return newA;
      }));

      log("Test de l'espace de stockage...");
      const clientsStr = JSON.stringify(clientsToSave);
      const apptsStr = JSON.stringify(apptsToSave);
      const invsStr = JSON.stringify(data.invoices || []);
      const productInvsStr = JSON.stringify(data.productInvoices || []);
      const internalRecordsStr = JSON.stringify(data.internalRecords || []);
      const configStr = JSON.stringify(data.config || INITIAL_CONFIG);

      // On teste d'abord l'écriture dans des clés de test
      try {
        localStorage.setItem('__test_quota__', clientsStr + apptsStr + invsStr + productInvsStr + internalRecordsStr);
        localStorage.removeItem('__test_quota__');
        log("Espace de stockage suffisant.");
      } catch (e) {
        throw new Error("MÉMOIRE SATURÉE : Le fichier est trop volumineux pour votre navigateur (trop de photos ?).");
      }

      log("Écriture définitive...");
      localStorage.setItem(KEYS.CLIENTS, clientsStr);
      localStorage.setItem(KEYS.APPOINTMENTS, apptsStr);
      localStorage.setItem(KEYS.INVOICES, invsStr);
      localStorage.setItem(KEYS.PRODUCT_INVOICES, productInvsStr);
      localStorage.setItem(KEYS.INTERNAL_RECORDS, internalRecordsStr);
      
      if (backupType === 'full' && data.config) {
        localStorage.setItem(KEYS.CONFIG, configStr);
      }

      log("SYNK : Données synchronisées avec succès.");
      return { success: true, message: `Importation ${backupType} réussie`, logs };
    } catch (e: any) {
      log(`ERREUR : ${e.message}`);
      return { success: false, message: e.message, logs };
    }
  },

  resetAll: () => {
    if (window.confirm("🚨 ATTENTION : Voulez-vous vraiment TOUT effacer ?")) {
      localStorage.clear();
      window.location.reload();
    }
  },

  setAutoBackupDirectory: async (handle: any) => {
    try {
      await set('groom_auto_backup_handle', handle);
    } catch (e) {
      console.error("Erreur sauvegarde handle", e);
    }
  },

  getAutoBackupDirectory: async (): Promise<any> => {
    try {
      return await get('groom_auto_backup_handle');
    } catch (e) {
      return null;
    }
  },

  performAutoBackupIfDue: async () => {
    const config = db.getConfig();
    if (!config.autoBackup?.enabled || !config.autoBackup.schedules) return;

    const handle = await db.getAutoBackupDirectory();
    if (!handle) return;

    // Verify permission silently
    if (typeof handle.queryPermission !== 'function') return;
    try {
      const permission = await handle.queryPermission({ mode: 'readwrite' });
      if (permission !== 'granted') return;
    } catch (e) {
      return;
    }

    const now = new Date();
    const schedules = config.autoBackup.schedules;
    const types: ('full' | 'partial' | 'photos')[] = ['full', 'partial', 'photos'];

    for (const type of types) {
      const schedule = schedules[type];
      if (!schedule || !schedule.enabled || !schedule.frequency) continue;

      const lastBackup = schedule.lastBackup ? new Date(schedule.lastBackup) : new Date(0);
      const hoursSinceLastBackup = (now.getTime() - lastBackup.getTime()) / (1000 * 60 * 60);

      if (hoursSinceLastBackup >= schedule.frequency) {
        try {
          const json = await db.exportAsJSON({ 
            excludePhotos: type === 'partial',
            photosOnly: type === 'photos'
          });
          const blob = new Blob([json], { type: 'application/json' });
          const filename = `kanine_autobackup_${type}_${now.toISOString().split('T')[0]}_${now.getHours()}h${now.getMinutes()}.json`;

          const fileHandle = await handle.getFileHandle(filename, { create: true });
          const writable = await fileHandle.createWritable();
          await writable.write(blob);
          await writable.close();

          // Update last backup time for THIS schedule
          schedule.lastBackup = now.toISOString();
          db.saveConfig(config);
          console.log(`Auto-backup (${type}) successful: ${filename}`);
        } catch (e) {
          console.error(`Auto-backup (${type}) failed:`, e);
        }
      }
    }
  }
};

