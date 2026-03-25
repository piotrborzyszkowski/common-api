export type ChoreFrequency = 'daily' | 'weekdays' | 'weekends' | 'custom';

export interface ChoreSchedule {
  frequency: ChoreFrequency;
  customDays?: number[];
  reminderTimes: string[];
  startDate: string;
  isActive: boolean;
}

export type ChoreInstanceStatus = 'pending' | 'done' | 'skipped';

export interface Family {
  id: string;
  name?: string;
  createdAt: string;
  ownerId: string;
}

export interface Parent {
  userId: string;
  familyId: string;
  email?: string;
  createdAt: string;
}

export interface Kid {
  id: string;
  familyId: string;
  name: string;
  avatarKey: string;
  createdAt: string;
  isActive: boolean;
}

export interface Chore {
  id: string;
  familyId: string;
  name: string;
  description?: string;
  assignedKidIds: string[];
  isMultiAssignee: boolean;
  schedule: ChoreSchedule;
  createdAt: string;
}

export interface ChoreInstance {
  id: string;
  familyId: string;
  choreId: string;
  kidId: string;
  date: string;
  scheduledTime: string;
  status: ChoreInstanceStatus;
  doneByKidId?: string;
  completedAt?: string;
}

export interface ChoreTemplate {
  name: string;
  category: string;
  defaultTime: string;
  defaultFrequency: ChoreFrequency;
}

export interface DaySummary {
  date: string;
  total: number;
  completed: number;
  percentage: number;
}

export interface TodayResponse {
  overdue: ChoreInstance[];
  dueNow: ChoreInstance[];
  laterToday: ChoreInstance[];
}
