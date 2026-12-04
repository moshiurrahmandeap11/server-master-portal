export interface IJobQueryFilters {
  searchTerm?: string;
  search?: string;
  q?: string;
  category?: string;
  education?: string;
  deadlineFilter?: string;
  deadline?: string;
  publishedFilter?: string;
  publishedAt?: string;
  statusFilter?: string;
  onlyUrgent?: boolean | string;
  organization?: string;
  district?: string;
  isFeatured?: boolean;
  closingSoon?: boolean;
  page?: number;
  limit?: number;
}
